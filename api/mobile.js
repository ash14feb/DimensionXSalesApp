const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const db = require('../utils/database');
const { authMiddleware, authorize } = require('../middleware/auth');
const { sendBroadcast } = require('../utils/fcm');

const ORDER_STATUSES = ['placed', 'confirmed', 'ready', 'completed', 'cancelled'];

const normalizePhone = (value) => {
    const digits = String(value || '').replace(/\D/g, '');
    return digits.length >= 10 && digits.length <= 15 ? digits : null;
};

const asInt = (value, fallback = 0) => {
    const n = parseInt(value, 10);
    return Number.isFinite(n) ? n : fallback;
};

const asMoney = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
};

const asBool = (value) => (value === true || value === 1 || value === '1' ? 1 : 0);

const requireAdmin = [authMiddleware, authorize('admin')];

// Push notifications (Firebase Cloud Messaging).
const pushToAllUsers = async ({ title, body, type = 'app', id = null }) => {
    try {
        const rows = await db.query('SELECT token FROM dx_push_tokens');
        const tokens = rows.map((row) => row.token).filter(Boolean);
        if (!tokens.length) {
            return { configured: true, sent: 0, failed: 0, invalidTokens: [] };
        }
        const result = await sendBroadcast(tokens, {
            title,
            body,
            data: { type, ...(id ? { id: String(id) } : {}) },
        });
        if (result.invalidTokens.length) {
            const placeholders = result.invalidTokens.map(() => '?').join(',');
            await db.query(
                `DELETE FROM dx_push_tokens WHERE token IN (${placeholders})`,
                result.invalidTokens
            );
        }
        return result;
    } catch (error) {
        console.error('Push broadcast error:', error);
        return { configured: false, sent: 0, failed: 0, invalidTokens: [] };
    }
};

// WhatsApp order alerts (UnifyLead template messages).
const UNIFYLEAD_MESSAGES_URL = 'https://unifylead.com/api/public/v1/messages/template';
const UNIFYLEAD_API_TOKEN = process.env.UNIFYLEAD_API_TOKEN || 'ul_live_bb5fcaba68a52a178a_ct57S_VJQ2DjR2VcdNkf_vhU8_A6924uevkzPjT_M9E';
const ORDER_ALERT_NUMBERS = ['919986439557', '917676301863'];

const toWhatsAppNumber = (value) => {
    const digits = String(value || '').replace(/\D/g, '');
    if (!digits) {
        return null;
    }
    return digits.length === 10 ? `91${digits}` : digits;
};

const buildOrderDetails = (orderCode, lines, total) => {
    const items = lines
        .map((line) => `${line.quantity} x ${line.product_name}`)
        .join(', ');
    return `Order ${orderCode}: ${items}. Total Rs ${total}.`;
};

const sendWhatsAppTemplate = async (to, variables) => {
    const response = await fetch(UNIFYLEAD_MESSAGES_URL, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${UNIFYLEAD_API_TOKEN}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            to,
            templateName: 'order_confirmed_on_app',
            language: 'en_US',
            variables,
        }),
    });
    if (!response.ok) {
        const text = await response.text().catch(() => '');
        console.error('WhatsApp template error:', to, response.status, text);
    }
};

const notifyOrderWhatsApp = async ({ name, phone, orderCode, lines, total }) => {
    const details = buildOrderDetails(orderCode, lines, total);
    const customerNumber = toWhatsAppNumber(phone);
    const alerts = ORDER_ALERT_NUMBERS.map((adminNumber) =>
        sendWhatsAppTemplate(adminNumber, [
            `You got new Order from ${name || 'a customer'}, ${phone}`,
            details,
        ])
    );
    if (customerNumber) {
        alerts.push(
            sendWhatsAppTemplate(customerNumber, [name || 'Customer', details])
        );
    }
    await Promise.allSettled(alerts);
};

const fetchOrderItems = async (orderIds) => {
    if (!orderIds.length) {
        return {};
    }
    const placeholders = orderIds.map(() => '?').join(',');
    const rows = await db.query(
        `SELECT order_id, product_id, product_name, unit_price, quantity, line_total
         FROM dx_order_items
         WHERE order_id IN (${placeholders})
         ORDER BY id ASC`,
        orderIds
    );
    const grouped = {};
    rows.forEach((row) => {
        (grouped[row.order_id] = grouped[row.order_id] || []).push(row);
    });
    return grouped;
};

// Cashfree payment gateway (online payments for shop orders).
const CASHFREE_CLIENT_ID = process.env.CASHFREE_CLIENT_ID || '';
const CASHFREE_CLIENT_SECRET = process.env.CASHFREE_CLIENT_SECRET || '';
const CASHFREE_HOST = process.env.CASHFREE_ENV === 'production'
    ? 'https://api.cashfree.com/pg'
    : 'https://sandbox.cashfree.com/pg';
const CASHFREE_SESSION_ENV = process.env.CASHFREE_ENV === 'production' ? 'PRODUCTION' : 'SANDBOX';
const cashfreeConfigured = Boolean(CASHFREE_CLIENT_ID && CASHFREE_CLIENT_SECRET);

const cashfreeRequest = async (path, options = {}) => {
    const response = await fetch(`${CASHFREE_HOST}${path}`, {
        ...options,
        headers: {
            'x-client-id': CASHFREE_CLIENT_ID,
            'x-client-secret': CASHFREE_CLIENT_SECRET,
            'x-api-version': '2023-08-01',
            'Content-Type': 'application/json',
            ...(options.headers || {}),
        },
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
        const error = new Error(payload.message || payload.detail || `Cashfree request failed (${response.status})`);
        error.status = response.status;
        throw error;
    }
    return payload;
};

const createCashfreeOrder = ({ orderCode, amount, phone, name }) =>
    cashfreeRequest('/orders', {
        method: 'POST',
        body: JSON.stringify({
            order_id: orderCode,
            order_amount: amount,
            order_currency: 'INR',
            customer_details: {
                customer_id: phone,
                customer_phone: phone,
                ...(name ? { customer_name: name } : {}),
            },
        }),
    });

const fetchCashfreeOrder = (orderCode) =>
    cashfreeRequest(`/orders/${encodeURIComponent(orderCode)}`);

// Returns an active payment session for the order, creating the Cashfree order
// on first use. The session is persisted so retries always have a valid token.
const ensureCashfreePayment = async ({ orderCode, amount, phone, name, savedSession = null }) => {
    let existing = null;
    try {
        existing = await fetchCashfreeOrder(orderCode);
    } catch (error) {
        if (error.status !== 404) {
            throw error;
        }
    }
    if (existing) {
        if (existing.order_status === 'PAID') {
            const error = new Error('This order is already paid');
            error.status = 409;
            throw error;
        }
        const sessionId = existing.payment_session_id || savedSession;
        if (!sessionId) {
            const error = new Error('This order can no longer be paid online');
            error.status = 409;
            throw error;
        }
        return { sessionId, cfOrderId: existing.cf_order_id || null };
    }
    const created = await createCashfreeOrder({ orderCode, amount, phone, name });
    return { sessionId: created.payment_session_id, cfOrderId: created.cf_order_id || null };
};

const verifyCashfreeSignature = ({ timestamp, rawBody, signature }) => {
    if (!CASHFREE_CLIENT_SECRET || !timestamp || !rawBody || !signature) {
        return false;
    }
    const expected = crypto
        .createHmac('sha256', CASHFREE_CLIENT_SECRET)
        .update(String(timestamp))
        .update(rawBody)
        .digest('base64');
    const a = Buffer.from(expected);
    const b = Buffer.from(String(signature));
    return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// ---------------------------------------------------------------------------
// Public endpoints used by the DimensionXSmartConnect mobile app.
// The app signs in with a mobile number only, so these are keyed by phone.
// ---------------------------------------------------------------------------

// @route   POST /api/mobile/users/register
// @desc    Record a mobile user on login (keeps name in sync with DX customers)
router.post('/users/register', async (req, res) => {
    try {
        const phone = normalizePhone(req.body.phone);
        if (!phone) {
            return res.status(400).json({ success: false, message: 'A valid phone number is required' });
        }
        const name = req.body.name ? String(req.body.name).trim().slice(0, 150) : null;

        await db.query(
            `INSERT INTO dx_mobile_users (phone, name, login_count, first_seen_at, last_login_at)
             VALUES (?, ?, 1, NOW(), NOW())
             ON DUPLICATE KEY UPDATE
                name = COALESCE(VALUES(name), name),
                login_count = login_count + 1,
                last_login_at = NOW()`,
            [phone, name]
        );

        res.json({ success: true, data: { phone, name } });
    } catch (error) {
        console.error('Mobile register error:', error);
        res.status(500).json({ success: false, message: 'Could not record the mobile user' });
    }
});

// @route   POST /api/mobile/users/push-token
// @desc    Store the device's FCM token so it can receive notifications
router.post('/users/push-token', async (req, res) => {
    try {
        const phone = normalizePhone(req.body.phone);
        const token = String(req.body.token || '').trim();
        if (!phone) {
            return res.status(400).json({ success: false, message: 'A valid phone number is required' });
        }
        if (token.length < 20 || token.length > 255) {
            return res.status(400).json({ success: false, message: 'A valid device token is required' });
        }

        await db.query(
            `INSERT INTO dx_push_tokens (phone, token, platform)
             VALUES (?, ?, 'android')
             ON DUPLICATE KEY UPDATE
                phone = VALUES(phone),
                platform = VALUES(platform),
                updated_at = NOW()`,
            [phone, token]
        );

        res.json({ success: true, data: { phone } });
    } catch (error) {
        console.error('Push token error:', error);
        res.status(500).json({ success: false, message: 'Could not register the device for notifications' });
    }
});

router.get('/banners', async (req, res) => {
    try {
        const rows = await db.query(
            `SELECT id, title, image_url, link_url, sort_order
             FROM dx_banners
             WHERE is_active = 1
             ORDER BY sort_order ASC, id DESC`
        );
        res.json({ success: true, data: rows });
    } catch (error) {
        console.error('Mobile banners error:', error);
        res.status(500).json({ success: false, message: 'Could not load banners' });
    }
});

router.get('/offers', async (req, res) => {
    try {
        const rows = await db.query(
            `SELECT id, title, details, image_url, created_at
             FROM dx_offers
             WHERE is_active = 1
             ORDER BY id DESC`
        );
        res.json({ success: true, data: rows });
    } catch (error) {
        console.error('Mobile offers error:', error);
        res.status(500).json({ success: false, message: 'Could not load offers' });
    }
});

router.get('/categories', async (req, res) => {
    try {
        const rows = await db.query(
            `SELECT id, name, sort_order
             FROM dx_categories
             WHERE is_active = 1
             ORDER BY sort_order ASC, name ASC`
        );
        res.json({ success: true, data: rows });
    } catch (error) {
        console.error('Mobile categories error:', error);
        res.status(500).json({ success: false, message: 'Could not load categories' });
    }
});

router.get('/products', async (req, res) => {
    try {
        const params = [];
        let sql = `SELECT p.id, p.category_id, p.name, p.description, p.image_url,
                          p.mrp, p.offer_price, p.stock_qty, c.name AS category_name
                   FROM dx_products p
                   LEFT JOIN dx_categories c ON c.id = p.category_id
                   WHERE p.is_active = 1`;
        const categoryId = asInt(req.query.category_id, 0);
        if (categoryId > 0) {
            sql += ' AND p.category_id = ?';
            params.push(categoryId);
        }
        sql += ' ORDER BY p.id DESC';

        const rows = await db.query(sql, params);
        res.json({ success: true, data: rows });
    } catch (error) {
        console.error('Mobile products error:', error);
        res.status(500).json({ success: false, message: 'Could not load products' });
    }
});

// @route   POST /api/mobile/orders
// @desc    Place an order (prices are always taken from the database)
router.post('/orders', async (req, res) => {
    try {
        const phone = normalizePhone(req.body.phone);
        if (!phone) {
            return res.status(400).json({ success: false, message: 'A valid phone number is required' });
        }

        const address = String(req.body.address || '').trim();
        if (!address) {
            return res.status(400).json({ success: false, message: 'Delivery address is required' });
        }

        const name = req.body.name ? String(req.body.name).trim().slice(0, 150) : null;
        const notes = req.body.notes ? String(req.body.notes).trim().slice(0, 500) : null;
        const paymentMethod = req.body.payment_method === 'online' ? 'online' : 'cod';
        const latitude = req.body.latitude === null || req.body.latitude === undefined
            ? null
            : Number(req.body.latitude);
        const longitude = req.body.longitude === null || req.body.longitude === undefined
            ? null
            : Number(req.body.longitude);

        const requestedItems = Array.isArray(req.body.items) ? req.body.items : [];
        const ids = [...new Set(requestedItems.map((item) => asInt(item.product_id, 0)).filter((id) => id > 0))];
        if (!ids.length) {
            return res.status(400).json({ success: false, message: 'No products selected' });
        }

        const placeholders = ids.map(() => '?').join(',');
        const products = await db.query(
            `SELECT id, name, offer_price, is_active FROM dx_products WHERE id IN (${placeholders})`,
            ids
        );
        const productMap = new Map(products.map((product) => [product.id, product]));

        let total = 0;
        const lines = [];
        requestedItems.forEach((item) => {
            const product = productMap.get(asInt(item.product_id, 0));
            if (!product || !product.is_active) {
                return;
            }
            const quantity = Math.max(1, Math.min(999, asInt(item.quantity, 1)));
            const unitPrice = asMoney(product.offer_price);
            const lineTotal = asMoney(unitPrice * quantity);
            total = asMoney(total + lineTotal);
            lines.push({
                product_id: product.id,
                product_name: product.name,
                unit_price: unitPrice,
                quantity,
                line_total: lineTotal,
            });
        });

        if (!lines.length) {
            return res.status(400).json({ success: false, message: 'No valid products in this order' });
        }

        const tempCode = `T${Date.now()}${Math.floor(Math.random() * 1000)}`;
        const conn = await db.getConnection();
        let orderId;
        let orderCode;
        try {
            await conn.beginTransaction();

            const [header] = await conn.execute(
                `INSERT INTO dx_orders
                    (order_code, user_phone, user_name, address, latitude, longitude, total_amount, status, notes, payment_method, payment_status)
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'placed', ?, ?, 'unpaid')`,
                [tempCode, phone, name, address, Number.isFinite(latitude) ? latitude : null,
                    Number.isFinite(longitude) ? longitude : null, total, notes, paymentMethod]
            );
            orderId = header.insertId;
            orderCode = `DXM${String(orderId).padStart(6, '0')}`;

            await conn.execute('UPDATE dx_orders SET order_code = ? WHERE id = ?', [orderCode, orderId]);

            for (const line of lines) {
                await conn.execute(
                    `INSERT INTO dx_order_items
                        (order_id, product_id, product_name, unit_price, quantity, line_total)
                     VALUES (?, ?, ?, ?, ?, ?)`,
                    [orderId, line.product_id, line.product_name, line.unit_price, line.quantity, line.line_total]
                );
            }

            await conn.commit();
        } catch (error) {
            await conn.rollback().catch(() => {});
            throw error;
        } finally {
            conn.release();
        }

        await db.query(
            `INSERT INTO dx_mobile_users (phone, name, login_count, first_seen_at, last_login_at)
             VALUES (?, ?, 1, NOW(), NOW())
             ON DUPLICATE KEY UPDATE
                name = COALESCE(VALUES(name), name),
                last_login_at = NOW()`,
            [phone, name]
        ).catch(() => {});

        let paymentSessionId = null;
        let paymentError = null;
        if (paymentMethod === 'online') {
            if (!cashfreeConfigured) {
                paymentError = 'Online payments are not available right now.';
            } else {
                try {
                    const payment = await ensureCashfreePayment({
                        orderCode,
                        amount: total,
                        phone,
                        name,
                    });
                    paymentSessionId = payment.sessionId;
                    await db.query(
                        `UPDATE dx_orders
                         SET cf_payment_session = ?, cf_order_id = COALESCE(?, cf_order_id)
                         WHERE id = ?`,
                        [payment.sessionId, payment.cfOrderId, orderId]
                    ).catch(() => {});
                } catch (error) {
                    console.error('Cashfree order create error:', error.message);
                    paymentError = error.status === 409
                        ? error.message
                        : 'Could not start the online payment.';
                }
            }
        }

        await notifyOrderWhatsApp({ name, phone, orderCode, lines, total });

        res.status(201).json({
            success: true,
            data: {
                id: orderId,
                order_code: orderCode,
                total_amount: total,
                status: 'placed',
                payment_method: paymentMethod,
                payment_status: 'unpaid',
                payment_session_id: paymentSessionId,
                cashfree_env: CASHFREE_SESSION_ENV,
                payment_error: paymentError,
                items: lines,
            },
        });
    } catch (error) {
        console.error('Mobile place order error:', error);
        res.status(500).json({ success: false, message: 'Could not place the order' });
    }
});

// @route   GET /api/mobile/orders?phone=
router.get('/orders', async (req, res) => {
    try {
        const phone = normalizePhone(req.query.phone);
        if (!phone) {
            return res.status(400).json({ success: false, message: 'A valid phone number is required' });
        }

        const orders = await db.query(
            `SELECT id, order_code, user_name, address, latitude, longitude,
                    total_amount, status, notes, payment_method, payment_status,
                    paid_amount, paid_at, created_at
             FROM dx_orders
             WHERE user_phone = ?
             ORDER BY id DESC
             LIMIT 100`,
            [phone]
        );

        const itemsByOrder = await fetchOrderItems(orders.map((order) => order.id));
        const data = orders.map((order) => ({ ...order, items: itemsByOrder[order.id] || [] }));

        res.json({ success: true, data });
    } catch (error) {
        console.error('Mobile orders error:', error);
        res.status(500).json({ success: false, message: 'Could not load orders' });
    }
});

// @route   GET /api/mobile/orders/:id/payment?phone=
// @desc    Payment status for an order (reconciles with Cashfree on demand)
router.get('/orders/:id/payment', async (req, res) => {
    try {
        const phone = normalizePhone(req.query.phone);
        const id = asInt(req.params.id, 0);
        if (!phone || id <= 0) {
            return res.status(400).json({ success: false, message: 'A valid phone number is required' });
        }

        const rows = await db.query(
            `SELECT id, order_code, total_amount, payment_method, payment_status, paid_amount, paid_at
             FROM dx_orders
             WHERE id = ? AND user_phone = ?`,
            [id, phone]
        );
        if (!rows.length) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }

        let order = rows[0];
        if (order.payment_method === 'online' && order.payment_status !== 'paid' && cashfreeConfigured) {
            try {
                const cfOrder = await fetchCashfreeOrder(order.order_code);
                if (cfOrder.order_status === 'PAID') {
                    const paidAmount = asMoney(cfOrder.order_amount ?? order.total_amount);
                    await db.query(
                        `UPDATE dx_orders
                         SET payment_status = 'paid', paid_amount = ?, paid_at = NOW()
                         WHERE id = ? AND payment_status <> 'paid'`,
                        [paidAmount, id]
                    );
                    order = { ...order, payment_status: 'paid', paid_amount: paidAmount };
                } else if (['EXPIRED', 'TERMINATED'].includes(cfOrder.order_status) && order.payment_status === 'unpaid') {
                    await db.query(
                        `UPDATE dx_orders SET payment_status = 'failed' WHERE id = ? AND payment_status = 'unpaid'`,
                        [id]
                    );
                    order = { ...order, payment_status: 'failed' };
                }
            } catch (error) {
                if (error.status !== 404) {
                    console.error('Cashfree order status error:', error.message);
                }
            }
        }

        res.json({ success: true, data: order });
    } catch (error) {
        console.error('Mobile payment status error:', error);
        res.status(500).json({ success: false, message: 'Could not load payment status' });
    }
});

// @route   POST /api/mobile/orders/:id/pay
// @desc    Start or resume the online payment for an existing order
router.post('/orders/:id/pay', async (req, res) => {
    try {
        const phone = normalizePhone(req.body.phone);
        const id = asInt(req.params.id, 0);
        if (!phone || id <= 0) {
            return res.status(400).json({ success: false, message: 'A valid phone number is required' });
        }
        if (!cashfreeConfigured) {
            return res.status(503).json({ success: false, message: 'Online payments are not available right now' });
        }

        const rows = await db.query(
            `SELECT id, order_code, user_name, total_amount, payment_method, payment_status, cf_payment_session
             FROM dx_orders
             WHERE id = ? AND user_phone = ?`,
            [id, phone]
        );
        if (!rows.length) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }

        const order = rows[0];
        if (order.payment_status === 'paid') {
            return res.status(409).json({ success: false, message: 'This order is already paid' });
        }
        if (order.payment_method !== 'online') {
            return res.status(400).json({ success: false, message: 'This order is set to pay at the store' });
        }

        const payment = await ensureCashfreePayment({
            orderCode: order.order_code,
            amount: asMoney(order.total_amount),
            phone,
            name: order.user_name,
            savedSession: order.cf_payment_session,
        });

        if (payment.sessionId !== order.cf_payment_session || !order.cf_payment_session) {
            await db.query(
                `UPDATE dx_orders
                 SET cf_payment_session = ?, cf_order_id = COALESCE(?, cf_order_id)
                 WHERE id = ?`,
                [payment.sessionId, payment.cfOrderId, id]
            );
        }

        if (order.payment_status === 'failed') {
            await db.query(
                `UPDATE dx_orders SET payment_status = 'unpaid' WHERE id = ? AND payment_status = 'failed'`,
                [id]
            );
        }

        res.json({
            success: true,
            data: { payment_session_id: payment.sessionId, cashfree_env: CASHFREE_SESSION_ENV },
        });
    } catch (error) {
        console.error('Cashfree payment start error:', error.message);
        const status = error.status === 409 ? 409 : 502;
        res.status(status).json({
            success: false,
            message: status === 409 ? error.message : 'Could not start the online payment',
        });
    }
});

// @route   POST /api/mobile/payments/webhook
// @desc    Cashfree webhook (public, signature verified) - source of truth for payments
router.post('/payments/webhook', async (req, res) => {
    try {
        if (!cashfreeConfigured) {
            return res.status(503).json({ success: false, message: 'Cashfree is not configured' });
        }
        const timestamp = req.get('x-webhook-timestamp');
        const signature = req.get('x-webhook-signature');
        if (!verifyCashfreeSignature({ timestamp, rawBody: req.rawBody, signature })) {
            return res.status(401).json({ success: false, message: 'Invalid webhook signature' });
        }

        const payload = req.body || {};
        const order = (payload.data && payload.data.order) || {};
        const payment = (payload.data && payload.data.payment) || {};
        const orderCode = String(order.order_id || '').trim();
        if (!orderCode) {
            return res.status(400).json({ success: false, message: 'Missing order id' });
        }

        const paymentStatus = String(payment.payment_status || '').toUpperCase();
        if (payload.type === 'PAYMENT_SUCCESS_WEBHOOK' || paymentStatus === 'SUCCESS') {
            await db.query(
                `UPDATE dx_orders
                 SET payment_status = 'paid',
                     cf_order_id = COALESCE(?, cf_order_id),
                     cf_payment_id = COALESCE(?, cf_payment_id),
                     paid_amount = ?,
                     paid_at = NOW()
                 WHERE order_code = ? AND payment_status <> 'paid'`,
                [
                    order.cf_order_id || null,
                    payment.cf_payment_id || null,
                    asMoney(payment.payment_amount ?? order.order_amount),
                    orderCode,
                ]
            );
        } else if (payload.type === 'PAYMENT_FAILED_WEBHOOK' || paymentStatus === 'FAILED') {
            await db.query(
                `UPDATE dx_orders
                 SET payment_status = 'failed',
                     cf_order_id = COALESCE(?, cf_order_id),
                     cf_payment_id = COALESCE(?, cf_payment_id)
                 WHERE order_code = ? AND payment_status = 'unpaid'`,
                [order.cf_order_id || null, payment.cf_payment_id || null, orderCode]
            );
        }

        res.json({ success: true });
    } catch (error) {
        console.error('Cashfree webhook error:', error);
        res.status(500).json({ success: false, message: 'Webhook processing failed' });
    }
});

// ---------------------------------------------------------------------------
// Admin endpoints used by the staff portal (JWT + admin).
// ---------------------------------------------------------------------------

// Mobile users -----------------------------------------------------------------
router.get('/admin/users', requireAdmin, async (req, res) => {
    try {
        const params = [];
        let sql = 'SELECT id, phone, name, first_seen_at, last_login_at, login_count FROM dx_mobile_users';
        const q = String(req.query.q || '').trim();
        if (q) {
            sql += ' WHERE phone LIKE ? OR name LIKE ?';
            params.push(`%${q}%`, `%${q}%`);
        }
        sql += ' ORDER BY last_login_at DESC LIMIT 500';

        const rows = await db.query(sql, params);
        res.json({ success: true, data: rows });
    } catch (error) {
        console.error('Admin mobile users error:', error);
        res.status(500).json({ success: false, message: 'Could not load mobile users' });
    }
});

// Banners ----------------------------------------------------------------------
router.get('/admin/banners', requireAdmin, async (req, res) => {
    try {
        const rows = await db.query(
            'SELECT * FROM dx_banners ORDER BY sort_order ASC, id DESC'
        );
        res.json({ success: true, data: rows });
    } catch (error) {
        console.error('Admin banners error:', error);
        res.status(500).json({ success: false, message: 'Could not load banners' });
    }
});

router.post('/admin/banners', requireAdmin, async (req, res) => {
    try {
        const { title, image_url, link_url } = req.body;
        if (!image_url) {
            return res.status(400).json({ success: false, message: 'Banner image is required' });
        }
        const header = await db.query(
            `INSERT INTO dx_banners (title, image_url, link_url, sort_order, is_active)
             VALUES (?, ?, ?, ?, ?)`,
            [
                title ? String(title).trim().slice(0, 150) : null,
                String(image_url).slice(0, 500),
                link_url ? String(link_url).slice(0, 500) : null,
                asInt(req.body.sort_order, 0),
                req.body.is_active === undefined ? 1 : asBool(req.body.is_active),
            ]
        );
        const [row] = await db.query('SELECT * FROM dx_banners WHERE id = ?', [header.insertId]);
        res.status(201).json({ success: true, data: row, message: 'Banner created' });
    } catch (error) {
        console.error('Create banner error:', error);
        res.status(500).json({ success: false, message: 'Could not create banner' });
    }
});

router.put('/admin/banners/:id', requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const existing = await db.query('SELECT id FROM dx_banners WHERE id = ?', [id]);
        if (!existing.length) {
            return res.status(404).json({ success: false, message: 'Banner not found' });
        }
        const { title, image_url, link_url } = req.body;
        await db.query(
            `UPDATE dx_banners
             SET title = ?, image_url = ?, link_url = ?, sort_order = ?, is_active = ?
             WHERE id = ?`,
            [
                title ? String(title).trim().slice(0, 150) : null,
                image_url ? String(image_url).slice(0, 500) : null,
                link_url ? String(link_url).slice(0, 500) : null,
                asInt(req.body.sort_order, 0),
                req.body.is_active === undefined ? 1 : asBool(req.body.is_active),
                id,
            ]
        );
        const [row] = await db.query('SELECT * FROM dx_banners WHERE id = ?', [id]);
        res.json({ success: true, data: row, message: 'Banner updated' });
    } catch (error) {
        console.error('Update banner error:', error);
        res.status(500).json({ success: false, message: 'Could not update banner' });
    }
});

router.delete('/admin/banners/:id', requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        await db.query('DELETE FROM dx_banners WHERE id = ?', [id]);
        res.json({ success: true, message: 'Banner deleted' });
    } catch (error) {
        console.error('Delete banner error:', error);
        res.status(500).json({ success: false, message: 'Could not delete banner' });
    }
});

// Offers -----------------------------------------------------------------------
router.get('/admin/offers', requireAdmin, async (req, res) => {
    try {
        const rows = await db.query('SELECT * FROM dx_offers ORDER BY id DESC');
        res.json({ success: true, data: rows });
    } catch (error) {
        console.error('Admin offers error:', error);
        res.status(500).json({ success: false, message: 'Could not load offers' });
    }
});

router.post('/admin/offers', requireAdmin, async (req, res) => {
    try {
        const { title, details, image_url } = req.body;
        if (!title || !image_url) {
            return res.status(400).json({ success: false, message: 'Title and image are required' });
        }
        const header = await db.query(
            `INSERT INTO dx_offers (title, details, image_url, is_active)
             VALUES (?, ?, ?, ?)`,
            [
                String(title).trim().slice(0, 200),
                details ? String(details) : null,
                String(image_url).slice(0, 500),
                req.body.is_active === undefined ? 1 : asBool(req.body.is_active),
            ]
        );
        const [row] = await db.query('SELECT * FROM dx_offers WHERE id = ?', [header.insertId]);
        if (row && Number(row.is_active) === 1) {
            await pushToAllUsers({
                title: `New offer: ${String(row.title).slice(0, 90)}`,
                body: row.details
                    ? String(row.details).slice(0, 160)
                    : 'Tap to see the latest offer in the app.',
                type: 'offer',
                id: row.id,
            });
        }
        res.status(201).json({ success: true, data: row, message: 'Offer created' });
    } catch (error) {
        console.error('Create offer error:', error);
        res.status(500).json({ success: false, message: 'Could not create offer' });
    }
});

router.put('/admin/offers/:id', requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const existing = await db.query('SELECT id FROM dx_offers WHERE id = ?', [id]);
        if (!existing.length) {
            return res.status(404).json({ success: false, message: 'Offer not found' });
        }
        const { title, details, image_url } = req.body;
        await db.query(
            `UPDATE dx_offers SET title = ?, details = ?, image_url = ?, is_active = ? WHERE id = ?`,
            [
                String(title || '').trim().slice(0, 200) || null,
                details ? String(details) : null,
                image_url ? String(image_url).slice(0, 500) : null,
                req.body.is_active === undefined ? 1 : asBool(req.body.is_active),
                id,
            ]
        );
        const [row] = await db.query('SELECT * FROM dx_offers WHERE id = ?', [id]);
        res.json({ success: true, data: row, message: 'Offer updated' });
    } catch (error) {
        console.error('Update offer error:', error);
        res.status(500).json({ success: false, message: 'Could not update offer' });
    }
});

router.delete('/admin/offers/:id', requireAdmin, async (req, res) => {
    try {
        await db.query('DELETE FROM dx_offers WHERE id = ?', [req.params.id]);
        res.json({ success: true, message: 'Offer deleted' });
    } catch (error) {
        console.error('Delete offer error:', error);
        res.status(500).json({ success: false, message: 'Could not delete offer' });
    }
});

// Categories -------------------------------------------------------------------
router.get('/admin/categories', requireAdmin, async (req, res) => {
    try {
        const rows = await db.query('SELECT * FROM dx_categories ORDER BY sort_order ASC, name ASC');
        res.json({ success: true, data: rows });
    } catch (error) {
        console.error('Admin categories error:', error);
        res.status(500).json({ success: false, message: 'Could not load categories' });
    }
});

router.post('/admin/categories', requireAdmin, async (req, res) => {
    try {
        const name = String(req.body.name || '').trim();
        if (!name) {
            return res.status(400).json({ success: false, message: 'Category name is required' });
        }
        const header = await db.query(
            `INSERT INTO dx_categories (name, sort_order, is_active) VALUES (?, ?, ?)`,
            [name.slice(0, 150), asInt(req.body.sort_order, 0), req.body.is_active === undefined ? 1 : asBool(req.body.is_active)]
        );
        const [row] = await db.query('SELECT * FROM dx_categories WHERE id = ?', [header.insertId]);
        res.status(201).json({ success: true, data: row, message: 'Category created' });
    } catch (error) {
        console.error('Create category error:', error);
        res.status(500).json({ success: false, message: 'Could not create category' });
    }
});

router.put('/admin/categories/:id', requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const existing = await db.query('SELECT id FROM dx_categories WHERE id = ?', [id]);
        if (!existing.length) {
            return res.status(404).json({ success: false, message: 'Category not found' });
        }
        const name = String(req.body.name || '').trim();
        if (!name) {
            return res.status(400).json({ success: false, message: 'Category name is required' });
        }
        await db.query(
            'UPDATE dx_categories SET name = ?, sort_order = ?, is_active = ? WHERE id = ?',
            [name.slice(0, 150), asInt(req.body.sort_order, 0), req.body.is_active === undefined ? 1 : asBool(req.body.is_active), id]
        );
        const [row] = await db.query('SELECT * FROM dx_categories WHERE id = ?', [id]);
        res.json({ success: true, data: row, message: 'Category updated' });
    } catch (error) {
        console.error('Update category error:', error);
        res.status(500).json({ success: false, message: 'Could not update category' });
    }
});

router.delete('/admin/categories/:id', requireAdmin, async (req, res) => {
    try {
        await db.query('DELETE FROM dx_categories WHERE id = ?', [req.params.id]);
        res.json({ success: true, message: 'Category deleted' });
    } catch (error) {
        console.error('Delete category error:', error);
        res.status(500).json({ success: false, message: 'Could not delete category' });
    }
});

// Products ---------------------------------------------------------------------
router.get('/admin/products', requireAdmin, async (req, res) => {
    try {
        const params = [];
        let sql = `SELECT p.*, c.name AS category_name
                   FROM dx_products p
                   LEFT JOIN dx_categories c ON c.id = p.category_id
                   WHERE 1 = 1`;
        const categoryId = asInt(req.query.category_id, 0);
        if (categoryId > 0) {
            sql += ' AND p.category_id = ?';
            params.push(categoryId);
        }
        sql += ' ORDER BY p.id DESC';
        const rows = await db.query(sql, params);
        res.json({ success: true, data: rows });
    } catch (error) {
        console.error('Admin products error:', error);
        res.status(500).json({ success: false, message: 'Could not load products' });
    }
});

const productPayload = (body) => {
    const categoryId = asInt(body.category_id, 0);
    return [
        categoryId > 0 ? categoryId : null,
        String(body.name || '').trim().slice(0, 200),
        body.description ? String(body.description) : null,
        body.image_url ? String(body.image_url).slice(0, 500) : null,
        asMoney(body.mrp),
        asMoney(body.offer_price),
        body.stock_qty === '' || body.stock_qty === null || body.stock_qty === undefined ? null : asInt(body.stock_qty, 0),
        body.is_active === undefined ? 1 : asBool(body.is_active),
    ];
};

router.post('/admin/products', requireAdmin, async (req, res) => {
    try {
        if (!String(req.body.name || '').trim()) {
            return res.status(400).json({ success: false, message: 'Product name is required' });
        }
        const header = await db.query(
            `INSERT INTO dx_products
                (category_id, name, description, image_url, mrp, offer_price, stock_qty, is_active)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            productPayload(req.body)
        );
        const [row] = await db.query(
            `SELECT p.*, c.name AS category_name FROM dx_products p
             LEFT JOIN dx_categories c ON c.id = p.category_id WHERE p.id = ?`,
            [header.insertId]
        );
        if (row && Number(row.is_active) === 1) {
            const price = asMoney(row.offer_price);
            const mrp = asMoney(row.mrp);
            await pushToAllUsers({
                title: `New in shop: ${String(row.name).slice(0, 90)}`,
                body: `Now ₹${price}${mrp > price ? ` (MRP ₹${mrp})` : ''}. Tap to shop.`,
                type: 'product',
                id: row.id,
            });
        }
        res.status(201).json({ success: true, data: row, message: 'Product created' });
    } catch (error) {
        console.error('Create product error:', error);
        res.status(500).json({ success: false, message: 'Could not create product' });
    }
});

router.put('/admin/products/:id', requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const existing = await db.query('SELECT id FROM dx_products WHERE id = ?', [id]);
        if (!existing.length) {
            return res.status(404).json({ success: false, message: 'Product not found' });
        }
        if (!String(req.body.name || '').trim()) {
            return res.status(400).json({ success: false, message: 'Product name is required' });
        }
        await db.query(
            `UPDATE dx_products
             SET category_id = ?, name = ?, description = ?, image_url = ?,
                 mrp = ?, offer_price = ?, stock_qty = ?, is_active = ?
             WHERE id = ?`,
            [...productPayload(req.body), id]
        );
        const [row] = await db.query(
            `SELECT p.*, c.name AS category_name FROM dx_products p
             LEFT JOIN dx_categories c ON c.id = p.category_id WHERE p.id = ?`,
            [id]
        );
        res.json({ success: true, data: row, message: 'Product updated' });
    } catch (error) {
        console.error('Update product error:', error);
        res.status(500).json({ success: false, message: 'Could not update product' });
    }
});

router.delete('/admin/products/:id', requireAdmin, async (req, res) => {
    try {
        await db.query('DELETE FROM dx_products WHERE id = ?', [req.params.id]);
        res.json({ success: true, message: 'Product deleted' });
    } catch (error) {
        console.error('Delete product error:', error);
        res.status(500).json({ success: false, message: 'Could not delete product' });
    }
});

// Live orders ------------------------------------------------------------------
router.get('/admin/orders', requireAdmin, async (req, res) => {
    try {
        const params = [];
        let sql = `SELECT * FROM dx_orders WHERE 1 = 1`;
        const status = String(req.query.status || '').trim();
        if (status && ORDER_STATUSES.includes(status)) {
            sql += ' AND status = ?';
            params.push(status);
        }
        const from = String(req.query.from || '').trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(from)) {
            sql += ' AND created_at >= ?';
            params.push(`${from} 00:00:00`);
        }
        const to = String(req.query.to || '').trim();
        if (/^\d{4}-\d{2}-\d{2}$/.test(to)) {
            sql += ' AND created_at <= ?';
            params.push(`${to} 23:59:59`);
        }
        const q = String(req.query.q || '').trim();
        if (q) {
            sql += ' AND (user_phone LIKE ? OR user_name LIKE ? OR order_code LIKE ?)';
            params.push(`%${q}%`, `%${q}%`, `%${q}%`);
        }
        sql += ' ORDER BY id DESC LIMIT 500';

        const orders = await db.query(sql, params);
        const itemsByOrder = await fetchOrderItems(orders.map((order) => order.id));
        const data = orders.map((order) => ({ ...order, items: itemsByOrder[order.id] || [] }));

        res.json({ success: true, data });
    } catch (error) {
        console.error('Admin orders error:', error);
        res.status(500).json({ success: false, message: 'Could not load orders' });
    }
});

router.put('/admin/orders/:id/status', requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const status = String(req.body.status || '').trim();
        if (!ORDER_STATUSES.includes(status)) {
            return res.status(400).json({ success: false, message: 'Invalid order status' });
        }
        const existing = await db.query('SELECT id FROM dx_orders WHERE id = ?', [id]);
        if (!existing.length) {
            return res.status(404).json({ success: false, message: 'Order not found' });
        }
        await db.query('UPDATE dx_orders SET status = ? WHERE id = ?', [status, id]);
        res.json({ success: true, message: 'Order status updated', data: { id: asInt(id), status } });
    } catch (error) {
        console.error('Update order status error:', error);
        res.status(500).json({ success: false, message: 'Could not update order status' });
    }
});

// Image upload (ImageKit proxy) -------------------------------------------------
router.post('/admin/notifications', requireAdmin, async (req, res) => {
    try {
        const title = String(req.body.title || '').trim().slice(0, 120);
        const body = String(req.body.body || '').trim().slice(0, 500);
        const type = ['app', 'offer', 'product'].includes(req.body.type) ? req.body.type : 'app';
        const targetId = req.body.id ? asInt(req.body.id, 0) : null;

        if (!title || !body) {
            return res.status(400).json({ success: false, message: 'Title and message are required' });
        }

        const result = await pushToAllUsers({
            title,
            body,
            type,
            id: targetId || null,
        });

        if (!result.configured) {
            return res.status(503).json({
                success: false,
                message: 'Push notifications are not configured on the server yet',
            });
        }

        res.json({
            success: true,
            data: { sent: result.sent, failed: result.failed },
            message: `Notification sent to ${result.sent} device${result.sent === 1 ? '' : 's'}`,
        });
    } catch (error) {
        console.error('Send notification error:', error);
        res.status(500).json({ success: false, message: 'Could not send the notification' });
    }
});

router.post('/admin/upload', requireAdmin, async (req, res) => {
    try {
        const privateKey = process.env.IMAGEKIT_PRIVATE_KEY;
        if (!privateKey) {
            return res.status(500).json({ success: false, message: 'Image uploads are not configured' });
        }

        const { file, fileName, folder } = req.body;
        const match = typeof file === 'string' ? /^data:([^;]+);base64,(.+)$/.exec(file) : null;
        if (!match) {
            return res.status(400).json({ success: false, message: 'A base64 image is required' });
        }

        const base64 = match[2];
        const approxBytes = Math.ceil((base64.length * 3) / 4);
        if (approxBytes > 10 * 1024 * 1024) {
            return res.status(400).json({ success: false, message: 'Image is too large (max 10MB)' });
        }

        const safeFolder = typeof folder === 'string' && folder.startsWith('/')
            ? folder
            : '/dimensionx-mobile';
        const auth = Buffer.from(`${privateKey}:`).toString('base64');

        const form = new FormData();
        form.append('file', base64);
        form.append('fileName', fileName ? String(fileName) : `upload-${Date.now()}.jpg`);
        form.append('folder', safeFolder);
        form.append('useUniqueFileName', 'true');

        const imageKitRes = await fetch('https://upload.imagekit.io/api/v1/files/upload', {
            method: 'POST',
            headers: { Authorization: `Basic ${auth}` },
            body: form,
        });

        const payload = await imageKitRes.json().catch(() => ({}));
        if (!imageKitRes.ok) {
            console.error('ImageKit upload failed:', payload);
            return res.status(502).json({
                success: false,
                message: payload.message || 'Image upload failed',
            });
        }

        res.json({
            success: true,
            data: { url: payload.url, fileId: payload.fileId, filePath: payload.filePath },
        });
    } catch (error) {
        console.error('Image upload error:', error);
        res.status(500).json({ success: false, message: 'Could not upload image' });
    }
});

module.exports = router;
