const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const db = require('../utils/database');
const mobileDb = require('../utils/mobileDatabase');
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
// Offer ticket coupon codes (offline-verifiable by the APOS desktop app).
// ---------------------------------------------------------------------------
const COUPON_SCOPES = ['all', 'spacewalk', 'dreamcube', 'arcade_package'];
const COUPON_CODE_SCOPES = ['all', 'store', 'dreamcube', 'spacewalk', 'robotics'];
const ALL_OFFER_SCOPES = [...new Set([...COUPON_SCOPES, ...COUPON_CODE_SCOPES])];
const COUPON_DISCOUNT_TYPES = ['percentage', 'amount'];
const COUPON_SCOPE_CODES = { all: 'A', spacewalk: 'S', dreamcube: 'D', arcade_package: 'P', store: 'T', robotics: 'R' };
const COUPON_SCOPE_LABELS = {
    all: 'All',
    store: 'Store',
    dreamcube: 'DreamCube',
    spacewalk: 'SpaceWalk',
    robotics: 'Robotics',
    arcade_package: 'Arcade Package',
};
const COUPON_CODE_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const COUPON_TAG_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
// Keep this value in sync with APOS_APP appsettings (TicketCode:SigningKey) or
// set TICKET_CODE_SECRET in the API environment and the matching APOS setting.
const TICKET_CODE_SECRET = process.env.TICKET_CODE_SECRET || 'DXTC-V1-d41f8c2a9b7e4d63';
// V2 compact code: DX2 + scope(1) + serial(4) + discount paise(4) + valid-from offset(5) + valid-until offset(5) + tag(8) = 30 chars.
// Keep the epoch and field layout in sync with APOS_APP/Services/TicketCouponService.cs.
const TICKET_CODE_EPOCH_MINUTES = Math.floor(Date.UTC(2020, 0, 1) / 60000);
const TICKET_CODE_MAX_SERIAL = Math.pow(36, 4) - 1;
const TICKET_CODE_MAX_DISCOUNT_PAISE = Math.pow(36, 4) - 1;
const TICKET_CODE_MAX_VALIDITY_OFFSET = Math.pow(36, 5) - 1;

const toBase36 = (value, length) => {
    let n = Math.max(0, Math.floor(Number(value) || 0));
    let out = '';
    while (n > 0) {
        out = COUPON_CODE_ALPHABET[n % 36] + out;
        n = Math.floor(n / 36);
    }
    return out.padStart(length, '0').slice(-length);
};

const bytesToBase32 = (buffer, chars) => {
    let bits = 0;
    let value = 0;
    let out = '';
    for (const byte of buffer) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5 && out.length < chars) {
            out += COUPON_TAG_ALPHABET[(value >>> (bits - 5)) & 31];
            bits -= 5;
            value &= (1 << bits) - 1;
        }
        if (out.length >= chars) break;
    }
    while (out.length < chars) {
        out += 'A';
    }
    return out;
};

// Offer validity is stored as India wall-clock time; convert it to UTC epoch
// minutes so the APOS app can verify it offline regardless of local timezone.
const istDateTimeToEpochMinutes = (value) => {
    if (!value) {
        return null;
    }
    const text = String(value).trim();
    const match = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/);
    if (match) {
        const utcMs = Date.UTC(
            Number(match[1]),
            Number(match[2]) - 1,
            Number(match[3]),
            Number(match[4] || 0),
            Number(match[5] || 0),
            Number(match[6] || 0)
        ) - (330 * 60 * 1000);
        return Math.floor(utcMs / 60000);
    }
    const parsed = new Date(text);
    return Number.isFinite(parsed.getTime()) ? Math.floor(parsed.getTime() / 60000) : null;
};

const normalizeDateTimeInput = (value) => {
    if (value === null || value === undefined || String(value).trim() === '') {
        return null;
    }
    const match = String(value).trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/);
    if (!match) {
        return null;
    }
    return `${match[1]}-${match[2]}-${match[3]} ${match[4] || '00'}:${match[5] || '00'}:${match[6] || '00'}`;
};

const generateTicketCouponCode = ({ serial, scope, discountAmount, validFrom, validUntil }) => {
    const scopeCode = COUPON_SCOPE_CODES[scope];
    if (!scopeCode) {
        throw new Error('Invalid coupon scope');
    }
    const serialNumber = Math.floor(Number(serial));
    if (!Number.isFinite(serialNumber) || serialNumber <= 0 || serialNumber > TICKET_CODE_MAX_SERIAL) {
        throw new Error('Coupon serial is out of range');
    }
    const discountPaise = Math.round(asMoney(discountAmount) * 100);
    if (discountPaise <= 0 || discountPaise > TICKET_CODE_MAX_DISCOUNT_PAISE) {
        throw new Error('Coupon discount is out of range');
    }
    const fromMin = validFrom === null || validFrom === undefined
        ? Math.floor(Date.now() / 60000)
        : Math.floor(Number(validFrom));
    const untilMin = Math.floor(Number(validUntil));
    if (!Number.isFinite(fromMin) || !Number.isFinite(untilMin) || untilMin <= fromMin) {
        throw new Error('Coupon validity is invalid');
    }
    const fromOffset = fromMin - TICKET_CODE_EPOCH_MINUTES;
    const untilOffset = untilMin - TICKET_CODE_EPOCH_MINUTES;
    if (fromOffset < 0 || untilOffset > TICKET_CODE_MAX_VALIDITY_OFFSET || untilOffset <= fromOffset) {
        throw new Error('Coupon validity is out of range');
    }
    const payload = `DX2${scopeCode}${toBase36(serialNumber, 4)}${toBase36(discountPaise, 4)}${toBase36(fromOffset, 5)}${toBase36(untilOffset, 5)}`;
    const tag = crypto
        .createHmac('sha256', TICKET_CODE_SECRET)
        .update(payload)
        .digest()
        .subarray(0, 5);
    return payload + bytesToBase32(tag, 8);
};

const formatCouponCode = (code) => {
    if (!code) {
        return null;
    }
    return String(code).replace(/(.{5})/g, '$1-').replace(/-$/, '');
};

const formatOfferValidity = (validFrom, validUntil) => {
    const formatOne = (value) => {
        if (!value) {
            return null;
        }
        const match = String(value).match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (!match) {
            return null;
        }
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        return `${Number(match[3])} ${months[Number(match[2]) - 1] || ''} ${match[1]}`;
    };
    const from = formatOne(validFrom);
    const until = formatOne(validUntil);
    if (from && until) {
        return `Valid ${from} - ${until}`;
    }
    if (until) {
        return `Valid till ${until}`;
    }
    if (from) {
        return `Valid from ${from}`;
    }
    return '';
};

const normalizeCouponCode = (value) => String(value || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '')
    .slice(0, 50);

const serializeOffer = (row) => {
    const offerKind = row.offer_kind === 'coupon' ? 'coupon' : 'promo';
    const rawType = String(row.discount_type || 'amount').toLowerCase();
    const discountType = offerKind === 'promo' && rawType === 'percentage' ? 'percentage' : 'amount';
    const storedValue = asMoney(row.discount_value);
    const legacyValue = asMoney(row.discount_amount);
    const discountValue = storedValue > 0 ? storedValue : legacyValue;
    return {
        id: asInt(row.id, 0),
        title: row.title,
        details: row.details || null,
        image_url: row.image_url || null,
        offer_kind: offerKind,
        coupon_code: normalizeCouponCode(row.coupon_code) || null,
        coupon_scope: row.coupon_scope || 'all',
        discount_type: discountType,
        discount_value: discountValue,
        discount_amount: legacyValue,
        purchase_price: asMoney(row.purchase_price),
        valid_from: row.valid_from || null,
        valid_until: row.valid_until || null,
        badge: row.badge || null,
        sort_order: asInt(row.sort_order, 0),
        is_active: asInt(row.is_active, 1),
        validity_label: formatOfferValidity(row.valid_from, row.valid_until),
        created_at: row.created_at,
    };
};

const serializeTicketCoupon = (row) => ({
    id: asInt(row.id, 0),
    coupon_code: formatCouponCode(row.coupon_code),
    offer_id: asInt(row.offer_id, 0),
    offer_title: row.offer_title || 'Offer',
    image_url: row.offer_image_url || null,
    coupon_scope: row.coupon_scope || 'all',
    discount_amount: asMoney(row.discount_amount),
    purchase_price: asMoney(row.purchase_price),
    valid_from: row.valid_from || null,
    valid_until: row.valid_until || null,
    payment_status: row.payment_status || 'unpaid',
    status: row.status || 'pending',
    paid_amount: asMoney(row.paid_amount),
    paid_at: row.paid_at || null,
    used_at: row.used_at || null,
    created_at: row.created_at,
    validity_label: formatOfferValidity(row.valid_from, row.valid_until),
});

const loadTicketCouponById = async (id, phone) => {
    const rows = await db.query(
        'SELECT * FROM dx_ticket_coupons WHERE id = ? AND user_phone = ?',
        [id, phone]
    );
    return rows[0] || null;
};

let ticketCouponTableReady = false;
const ensureTicketCouponTable = async () => {
    if (ticketCouponTableReady) {
        return;
    }
    try {
        await db.query(
            `CREATE TABLE IF NOT EXISTS dx_ticket_coupons (
                id INT NOT NULL AUTO_INCREMENT,
                coupon_code VARCHAR(80) DEFAULT NULL,
                offer_id INT NOT NULL,
                offer_title VARCHAR(200) NOT NULL,
                offer_image_url VARCHAR(500) DEFAULT NULL,
                user_phone VARCHAR(20) NOT NULL,
                user_name VARCHAR(150) DEFAULT NULL,
                coupon_scope VARCHAR(30) NOT NULL DEFAULT 'all',
                discount_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
                purchase_price DECIMAL(10,2) NOT NULL DEFAULT 0.00,
                valid_from DATETIME DEFAULT NULL,
                valid_until DATETIME DEFAULT NULL,
                order_code VARCHAR(80) DEFAULT NULL,
                cf_payment_session VARCHAR(500) DEFAULT NULL,
                cf_order_id VARCHAR(100) DEFAULT NULL,
                cf_payment_id VARCHAR(100) DEFAULT NULL,
                payment_status VARCHAR(20) NOT NULL DEFAULT 'unpaid',
                status VARCHAR(20) NOT NULL DEFAULT 'pending',
                paid_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00,
                paid_at DATETIME DEFAULT NULL,
                used_at DATETIME DEFAULT NULL,
                used_by VARCHAR(100) DEFAULT NULL,
                created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
                PRIMARY KEY (id),
                UNIQUE KEY uniq_coupon_code (coupon_code),
                UNIQUE KEY uniq_coupon_order (order_code),
                KEY idx_coupon_phone (user_phone),
                KEY idx_coupon_offer (offer_id),
                KEY idx_coupon_status (status)
            ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`
        );
        ticketCouponTableReady = true;
    } catch (error) {
        // Best-effort only; existing tables keep working even if DDL is restricted.
        console.error('Ticket coupon table ensure warning:', error.message);
    }
};

let couponOfferSchemaReady = false;
const ensureCouponOfferSchema = async () => {
    if (couponOfferSchemaReady) {
        return;
    }
    const statements = [
        'ALTER TABLE dx_offers ADD COLUMN coupon_code VARCHAR(50) DEFAULT NULL',
        "ALTER TABLE dx_offers ADD COLUMN discount_type VARCHAR(20) NOT NULL DEFAULT 'amount'",
        'ALTER TABLE dx_offers ADD COLUMN discount_value DECIMAL(10,2) NOT NULL DEFAULT 0.00',
        'ALTER TABLE dx_orders ADD COLUMN coupon_code VARCHAR(50) DEFAULT NULL',
        'ALTER TABLE dx_orders ADD COLUMN coupon_discount DECIMAL(10,2) NOT NULL DEFAULT 0.00',
        'ALTER TABLE dx_mobile_bookings ADD COLUMN coupon_code VARCHAR(50) DEFAULT NULL',
        'ALTER TABLE dx_mobile_bookings ADD COLUMN coupon_discount DECIMAL(10,2) NOT NULL DEFAULT 0.00',
    ];
    for (const statement of statements) {
        try {
            await db.query(statement);
        } catch (error) {
            if (!/duplicate column|already exists/i.test(String(error && error.message))) {
                console.error('Coupon offer schema warning:', error.message);
            }
        }
    }
    couponOfferSchemaReady = true;
};

const resolveOfferScopeForCategory = (slug, name) => {
    const haystack = `${slug || ''} ${name || ''}`.toLowerCase();
    if (haystack.includes('robot')) return 'robotics';
    if (haystack.includes('dream')) return 'dreamcube';
    if (haystack.includes('space')) return 'spacewalk';
    if (haystack.includes('store') || haystack.includes('shop')) return 'store';
    return 'all';
};

const computeCouponOfferDiscount = (offer, amount) => {
    const base = Math.max(0, asMoney(amount));
    const rawType = String(offer.discount_type || 'amount').toLowerCase();
    const discountType = rawType === 'percentage' ? 'percentage' : 'amount';
    const storedValue = asMoney(offer.discount_value);
    const legacyValue = asMoney(offer.discount_amount);
    const discountValue = Math.max(0, storedValue > 0 ? storedValue : legacyValue);
    let discount = discountType === 'percentage'
        ? (base * Math.min(100, discountValue)) / 100
        : Math.min(base, discountValue);
    discount = asMoney(Math.min(base, Math.max(0, discount)));
    return { discount, discount_type: discountType, discount_value: discountValue };
};

const validateCouponForScope = async (rawCode, requestedScope, amount) => {
    const code = normalizeCouponCode(rawCode);
    if (!code) {
        return { error: 'Enter a coupon code' };
    }
    await ensureCouponOfferSchema();
    const scope = COUPON_CODE_SCOPES.includes(String(requestedScope || '').toLowerCase())
        ? String(requestedScope).toLowerCase()
        : 'all';
    const rows = await db.query(
        `SELECT * FROM dx_offers
         WHERE UPPER(TRIM(COUPON_CODE)) = ?
           AND (offer_kind = 'promo' OR offer_kind IS NULL OR offer_kind = '')
         ORDER BY is_active DESC, sort_order ASC, id DESC`,
        [code]
    );
    if (!rows.length) {
        return { error: 'Invalid coupon code' };
    }
    const active = rows.find((row) => asInt(row.is_active, 1) === 1);
    if (!active) {
        return { error: 'This coupon code is no longer active' };
    }
    const offer = active;
    const nowMinutes = Math.floor(Date.now() / 60000);
    const validFromValue = normalizeDateTimeInput(offer.valid_from);
    const validUntilValue = normalizeDateTimeInput(offer.valid_until);
    const validFromMin = istDateTimeToEpochMinutes(validFromValue);
    const validUntilMin = istDateTimeToEpochMinutes(validUntilValue);
    if (validUntilMin === null) {
        return { error: 'This coupon code is not configured with a validity date' };
    }
    if (validFromMin !== null && nowMinutes < validFromMin) {
        return { error: 'This coupon code is not active yet' };
    }
    if (nowMinutes > validUntilMin) {
        return { error: 'This coupon code has expired' };
    }
    const offerScope = COUPON_CODE_SCOPES.includes(String(offer.coupon_scope || '').toLowerCase())
        ? String(offer.coupon_scope).toLowerCase()
        : 'all';
    if (offerScope !== 'all' && scope !== 'all' && offerScope !== scope) {
        const label = COUPON_SCOPE_LABELS[offerScope] || offerScope;
        return { error: `This coupon code is only valid for ${label}` };
    }
    const calculated = computeCouponOfferDiscount(offer, amount);
    if (calculated.discount <= 0) {
        return { error: 'This coupon code has no discount available for this order' };
    }
    return {
        code,
        offer,
        scope: offerScope,
        ...calculated,
    };
};

const finalizeTicketCouponPaid = async (orderCode, { cfOrderId = null, cfPaymentId = null, paidAmount = null } = {}) => {
    const conn = await db.getConnection();
    let coupon = null;
    try {
        await conn.beginTransaction();
        const [rows] = await conn.execute(
            'SELECT * FROM dx_ticket_coupons WHERE order_code = ? FOR UPDATE',
            [orderCode]
        );
        coupon = rows[0] || null;
        if (!coupon) {
            await conn.rollback();
            return null;
        }
        if (coupon.payment_status === 'paid' && coupon.coupon_code) {
            await conn.commit();
            return coupon;
        }

        const amount = paidAmount === null || paidAmount === undefined || !Number.isFinite(Number(paidAmount))
            ? asMoney(coupon.purchase_price)
            : asMoney(paidAmount);
        let validFrom = istDateTimeToEpochMinutes(coupon.valid_from);
        const nowMinutes = Math.floor(Date.now() / 60000);
        if (validFrom === null) {
            validFrom = nowMinutes;
        }
        let validUntil = istDateTimeToEpochMinutes(coupon.valid_until);
        if (validUntil === null || validUntil <= validFrom) {
            validUntil = validFrom + (30 * 24 * 60);
        }
        const couponCode = generateTicketCouponCode({
            serial: asInt(coupon.id, 0),
            scope: coupon.coupon_scope || 'all',
            discountAmount: coupon.discount_amount,
            validFrom,
            validUntil,
        });

        await conn.execute(
            `UPDATE dx_ticket_coupons
             SET coupon_code = ?,
                 payment_status = 'paid',
                 status = CASE WHEN status = 'used' THEN 'used' ELSE 'issued' END,
                 paid_amount = ?,
                 paid_at = NOW(),
                 cf_order_id = COALESCE(?, cf_order_id),
                 cf_payment_id = COALESCE(?, cf_payment_id)
             WHERE id = ?`,
            [couponCode, amount, cfOrderId, cfPaymentId, coupon.id]
        );
        await conn.commit();
        return {
            ...coupon,
            coupon_code: couponCode,
            payment_status: 'paid',
            status: coupon.status === 'used' ? 'used' : 'issued',
            paid_amount: amount,
            cf_payment_id: cfPaymentId || coupon.cf_payment_id,
        };
    } catch (error) {
        await conn.rollback().catch(() => {});
        throw error;
    } finally {
        conn.release();
    }
};

const markTicketCouponFailed = async (orderCode, { cfOrderId = null, cfPaymentId = null } = {}) => {
    const rows = await db.query(
        'SELECT id, payment_status FROM dx_ticket_coupons WHERE order_code = ?',
        [orderCode]
    );
    if (!rows.length) {
        return false;
    }
    await db.query(
        `UPDATE dx_ticket_coupons
         SET payment_status = 'failed',
             status = 'failed',
             cf_order_id = COALESCE(?, cf_order_id),
             cf_payment_id = COALESCE(?, cf_payment_id)
         WHERE order_code = ? AND payment_status = 'unpaid'`,
        [cfOrderId, cfPaymentId, orderCode]
    );
    return true;
};

const reconcileTicketCouponPayment = async (coupon) => {
    if (!coupon || coupon.payment_status === 'paid' || !cashfreeConfigured || !coupon.order_code) {
        return;
    }
    try {
        const cfOrder = await fetchCashfreeOrder(coupon.order_code);
        if (cfOrder.order_status === 'PAID') {
            await finalizeTicketCouponPaid(coupon.order_code, {
                cfOrderId: cfOrder.cf_order_id || null,
                paidAmount: cfOrder.order_amount ?? coupon.purchase_price,
            });
        } else if (['EXPIRED', 'TERMINATED'].includes(cfOrder.order_status) && coupon.payment_status === 'unpaid') {
            await markTicketCouponFailed(coupon.order_code, {
                cfOrderId: cfOrder.cf_order_id || null,
            });
        }
    } catch (error) {
        if (error.status !== 404) {
            console.error('Cashfree coupon status error:', error.message);
        }
    }
};

const normalizeOfferPayload = (body, existing = null) => {
    const pick = (key, fallback) => (body[key] !== undefined ? body[key] : fallback);
    const title = String(pick('title', existing ? existing.title : '') || '').trim().slice(0, 200);
    if (!title) {
        return { error: 'Title is required' };
    }
    const offerKindRaw = String(pick('offer_kind', existing ? existing.offer_kind : 'promo') || 'promo').trim().toLowerCase();
    const offerKind = offerKindRaw === 'coupon' ? 'coupon' : 'promo';
    const scopeRaw = String(pick('coupon_scope', existing ? existing.coupon_scope : 'all') || 'all').trim().toLowerCase();
    const allowedScopes = offerKind === 'coupon' ? ALL_OFFER_SCOPES : COUPON_CODE_SCOPES;
    const couponScope = allowedScopes.includes(scopeRaw) ? scopeRaw : 'all';
    const couponCode = normalizeCouponCode(pick('coupon_code', existing ? existing.coupon_code : ''));
    const rawDiscountType = String(pick('discount_type', existing ? existing.discount_type : 'amount') || 'amount').trim().toLowerCase();
    const discountType = rawDiscountType === 'percentage' ? 'percentage' : 'amount';
    const existingValue = existing
        ? (asMoney(existing.discount_value) > 0 ? existing.discount_value : existing.discount_amount)
        : 0;
    const discountValue = Math.max(0, asMoney(pick('discount_value', pick('discount_amount', existingValue))));
    const discountAmount = Math.max(0, asMoney(pick('discount_amount', existing ? existing.discount_amount : 0)));
    const purchasePrice = Math.max(0, asMoney(pick('purchase_price', existing ? existing.purchase_price : 0)));
    const validFrom = normalizeDateTimeInput(pick('valid_from', existing ? existing.valid_from : null));
    const validUntil = normalizeDateTimeInput(pick('valid_until', existing ? existing.valid_until : null));
    const badge = pick('badge', existing ? existing.badge : null);
    const sortOrder = asInt(pick('sort_order', existing ? existing.sort_order : 0), 0);
    const imageUrl = pick('image_url', existing ? existing.image_url : '');
    const details = pick('details', existing ? existing.details : null);
    const isActive = pick('is_active', existing ? existing.is_active : 1);

    const fromMin = validFrom ? istDateTimeToEpochMinutes(validFrom) : null;
    const untilMin = validUntil ? istDateTimeToEpochMinutes(validUntil) : null;
    if (!validUntil || !Number.isFinite(untilMin)) {
        return { error: 'Validity end date is required for all offers' };
    }
    if (validFrom && !Number.isFinite(fromMin)) {
        return { error: 'Validity start date is invalid' };
    }
    if (fromMin !== null && untilMin <= fromMin) {
        return { error: 'Validity end must be after the start' };
    }

    let finalDiscountAmount = discountAmount;
    let finalDiscountType = 'amount';
    let finalDiscountValue = discountValue;
    let finalCouponCode = null;

    if (offerKind === 'coupon') {
        if (discountAmount <= 0) {
            return { error: 'Discount amount is required for a ticket coupon offer' };
        }
        if (Math.round(discountAmount * 100) > TICKET_CODE_MAX_DISCOUNT_PAISE) {
            return { error: 'Discount amount is too large' };
        }
        finalDiscountType = 'amount';
        finalDiscountValue = discountAmount;
    } else {
        if (!couponCode || couponCode.length < 3) {
            return { error: 'Coupon code is required (minimum 3 characters)' };
        }
        if (!/^[A-Z0-9_-]+$/.test(couponCode)) {
            return { error: 'Coupon code can contain only letters, numbers, dash and underscore' };
        }
        if (discountValue <= 0) {
            return { error: 'Discount value is required for a coupon code offer' };
        }
        if (discountType === 'percentage' && discountValue > 100) {
            return { error: 'Percentage discount cannot be more than 100' };
        }
        if (discountType === 'amount' && Math.round(discountValue * 100) > TICKET_CODE_MAX_DISCOUNT_PAISE) {
            return { error: 'Discount amount is too large' };
        }
        finalDiscountType = discountType;
        finalDiscountValue = discountValue;
        finalDiscountAmount = discountValue;
        finalCouponCode = couponCode;
    }

    return {
        values: {
            title,
            details: details ? String(details) : null,
            image_url: imageUrl ? String(imageUrl).slice(0, 500) : '',
            offer_kind: offerKind,
            coupon_code: finalCouponCode,
            coupon_scope: couponScope,
            discount_type: finalDiscountType,
            discount_value: finalDiscountValue,
            discount_amount: finalDiscountAmount,
            purchase_price: offerKind === 'coupon' ? purchasePrice : 0,
            valid_from: validFrom,
            valid_until: validUntil,
            badge: badge ? String(badge).trim().slice(0, 60) : null,
            sort_order: sortOrder,
            is_active: asBool(isActive),
        },
    };
};

// ---------------------------------------------------------------------------
// Dynamic tickets, loyalty points and ticket bookings.
// ---------------------------------------------------------------------------

const DEFAULT_POINTS_PER_RUPEE = 10;

const slugify = (value) => {
    const slug = String(value || '')
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 80);
    return slug || `ticket-${Date.now()}`;
};

let appUpdateSchemaReady = false;
const ensureAppUpdateSchema = async () => {
    if (appUpdateSchemaReady) {
        return;
    }
    const statements = [
        'ALTER TABLE dx_mobile_settings ADD COLUMN app_latest_version_code INT NOT NULL DEFAULT 0',
        'ALTER TABLE dx_mobile_settings ADD COLUMN app_latest_version_name VARCHAR(30) DEFAULT NULL',
        'ALTER TABLE dx_mobile_settings ADD COLUMN app_update_url VARCHAR(500) DEFAULT NULL',
        'ALTER TABLE dx_mobile_settings ADD COLUMN app_update_message VARCHAR(300) DEFAULT NULL',
    ];
    for (const statement of statements) {
        try {
            await db.query(statement);
        } catch (error) {
            if (!/duplicate column|already exists/i.test(String(error && error.message))) {
                console.error('App update schema warning:', error.message);
            }
        }
    }
    appUpdateSchemaReady = true;
};

let productMediaSchemaReady = false;
const ensureProductMediaSchema = async () => {
    if (productMediaSchemaReady) {
        return;
    }
    const statements = [
        'ALTER TABLE dx_products ADD COLUMN is_highlighted TINYINT(1) NOT NULL DEFAULT 0',
        'ALTER TABLE dx_products ADD COLUMN image_urls TEXT NULL',
    ];
    for (const statement of statements) {
        try {
            await db.query(statement);
        } catch (error) {
            if (!/duplicate column|already exists/i.test(String(error && error.message))) {
                console.error('Product media schema warning:', error.message);
            }
        }
    }
    productMediaSchemaReady = true;
};

let mobileUserProfileSchemaReady = false;
const ensureMobileUserProfileSchema = async () => {
    if (mobileUserProfileSchemaReady) {
        return;
    }
    const statements = [
        'ALTER TABLE dx_mobile_users ADD COLUMN email VARCHAR(190) DEFAULT NULL',
        'ALTER TABLE dx_mobile_users ADD COLUMN dob DATE DEFAULT NULL',
        'ALTER TABLE dx_mobile_users ADD COLUMN city VARCHAR(120) DEFAULT NULL',
    ];
    for (const statement of statements) {
        try {
            await db.query(statement);
        } catch (error) {
            if (!/duplicate column|already exists/i.test(String(error && error.message))) {
                console.error('Mobile user profile schema warning:', error.message);
            }
        }
    }
    mobileUserProfileSchemaReady = true;
};

const parseImageUrlList = (value) => {
    let raw = [];
    if (Array.isArray(value)) {
        raw = value;
    } else if (typeof value === 'string' && value.trim()) {
        const text = value.trim();
        if (text.startsWith('[')) {
            try {
                const parsed = JSON.parse(text);
                raw = Array.isArray(parsed) ? parsed : [text];
            } catch (_) {
                raw = text.split(/[\n,]+/);
            }
        } else {
            raw = text.split(/[\n,]+/);
        }
    }
    const seen = new Set();
    const urls = [];
    for (const item of raw) {
        const url = String(item || '').trim().slice(0, 500);
        if (url && !seen.has(url)) {
            seen.add(url);
            urls.push(url);
        }
    }
    return urls.slice(0, 10);
};

const serializeProductRow = (row) => {
    if (!row) {
        return row;
    }
    const gallery = parseImageUrlList(row.image_urls);
    const primary = row.image_url ? String(row.image_url).trim().slice(0, 500) : '';
    if (primary && !gallery.includes(primary)) {
        gallery.unshift(primary);
    }
    const imageUrl = primary || gallery[0] || null;
    return {
        ...row,
        image_url: imageUrl,
        image_urls: gallery,
        is_highlighted: asInt(row.is_highlighted, 0) === 1,
    };
};

const pad2 = (value) => String(value).padStart(2, '0');

const formatDobForApi = (value) => {
    if (!value) {
        return null;
    }
    if (value instanceof Date && Number.isFinite(value.getTime())) {
        return `${value.getFullYear()}-${pad2(value.getMonth() + 1)}-${pad2(value.getDate())}`;
    }
    const text = String(value).trim();
    const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (iso) {
        return `${iso[1]}-${iso[2]}-${iso[3]}`;
    }
    const display = text.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
    if (display) {
        const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
        const month = months.indexOf(display[2].toLowerCase());
        if (month >= 0) {
            return `${display[3]}-${pad2(month + 1)}-${pad2(Number(display[1]))}`;
        }
    }
    return null;
};

const parseDobForDb = (value) => {
    const text = String(value || '').trim();
    if (!text) {
        return { value: null };
    }
    let year;
    let month;
    let day;
    const iso = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (iso) {
        year = Number(iso[1]);
        month = Number(iso[2]);
        day = Number(iso[3]);
    } else {
        const display = text.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/);
        if (!display) {
            return { error: 'Enter date of birth as YYYY-MM-DD or DD-MMM-YYYY' };
        }
        const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
        month = months.indexOf(display[2].toLowerCase()) + 1;
        if (month <= 0) {
            return { error: 'Enter a valid date of birth' };
        }
        day = Number(display[1]);
        year = Number(display[3]);
    }
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
        date.getUTCFullYear() !== year ||
        date.getUTCMonth() !== month - 1 ||
        date.getUTCDate() !== day ||
        year < 1900
    ) {
        return { error: 'Enter a valid date of birth' };
    }
    if (date.getTime() > Date.now()) {
        return { error: 'Date of birth cannot be in the future' };
    }
    return { value: `${year}-${pad2(month)}-${pad2(day)}` };
};

const loadMobileSettings = async () => {
    await ensureAppUpdateSchema();
    const rows = await db.query(
        `SELECT signup_loyalty_points, points_per_rupee,
                robozone_enabled, robozone_badge, robozone_title, robozone_subtitle,
                robozone_image_url, robozone_cta_label, robozone_category_id,
                free_play_home_enabled,
                app_latest_version_code, app_latest_version_name, app_update_url, app_update_message
         FROM dx_mobile_settings WHERE id = 1`
    );
    const row = rows[0] || {};
    const rate = Number(row.points_per_rupee);
    const robozoneCategoryId = asInt(row.robozone_category_id, 0);
    return {
        signup_loyalty_points: Math.max(0, asInt(row.signup_loyalty_points, 0)),
        points_per_rupee: Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_POINTS_PER_RUPEE,
        robozone_enabled: asInt(row.robozone_enabled, 1) === 1,
        robozone_badge: row.robozone_badge || 'ROBOZONE',
        robozone_title: row.robozone_title || '5 MODULE ROBOTICS JOURNEY',
        robozone_subtitle: row.robozone_subtitle || 'EXPLORE • BUILD • CODE • CREATE • INNOVATE',
        robozone_image_url: row.robozone_image_url || null,
        robozone_cta_label: row.robozone_cta_label || 'VIEW ROBOZONE',
        robozone_category_id: robozoneCategoryId > 0 ? robozoneCategoryId : null,
        free_play_home_enabled: asInt(row.free_play_home_enabled, 1) === 1,
        app_latest_version_code: Math.max(0, asInt(row.app_latest_version_code, 0)),
        app_latest_version_name: row.app_latest_version_name || null,
        app_update_url: row.app_update_url || null,
        app_update_message: row.app_update_message || null,
    };
};

const getMobileUser = async (phone) => {
    await ensureMobileUserProfileSchema();
    const rows = await db.query(
        `SELECT u.id, u.phone, u.name, u.email, u.dob, u.city,
                u.first_seen_at, u.last_login_at, u.login_count,
                u.loyalty_points, u.total_points_earned,
                (SELECT COUNT(*) FROM dx_mobile_bookings b
                  WHERE b.user_phone = u.phone AND b.payment_status = 'paid' AND b.status = 'confirmed') AS bookings_count,
                (SELECT COALESCE(SUM(b.total_amount), 0) FROM dx_mobile_bookings b
                  WHERE b.user_phone = u.phone AND b.payment_status = 'paid' AND b.status = 'confirmed') AS total_spent
         FROM dx_mobile_users u
         WHERE u.phone = ?`,
        [phone]
    );
    if (!rows.length) {
        return null;
    }
    const user = rows[0];
    return {
        ...user,
        email: user.email || null,
        dob: formatDobForApi(user.dob),
        city: user.city || null,
        loyalty_points: asInt(user.loyalty_points, 0),
        total_points_earned: asInt(user.total_points_earned, 0),
        bookings_count: asInt(user.bookings_count, 0),
        total_spent: asMoney(user.total_spent),
    };
};

const ensureMobileUser = async (phone, name = null, { touchLogin = true } = {}) => {
    const existing = await getMobileUser(phone);
    if (existing) {
        if (touchLogin) {
            await db.query(
                `UPDATE dx_mobile_users
                 SET name = COALESCE(?, name), login_count = login_count + 1, last_login_at = NOW()
                 WHERE phone = ?`,
                [name, phone]
            );
        } else if (name) {
            await db.query(
                'UPDATE dx_mobile_users SET name = COALESCE(name, ?) WHERE phone = ?',
                [name, phone]
            );
        }
        return { user: existing, isNew: false };
    }

    const settings = await loadMobileSettings();
    const bonus = settings.signup_loyalty_points;
    try {
        await db.query(
            `INSERT INTO dx_mobile_users
                (phone, name, login_count, first_seen_at, last_login_at, loyalty_points, total_points_earned)
             VALUES (?, ?, 1, NOW(), NOW(), ?, ?)`,
            [phone, name, bonus, bonus]
        );
        if (bonus > 0) {
            await db.query(
                `INSERT INTO dx_loyalty_ledger
                    (user_phone, kind, points, reference, note, balance_after)
                 VALUES (?, 'signup', ?, 'SIGNUP', 'Welcome loyalty points', ?)`,
                [phone, bonus, bonus]
            );
        }
    } catch (error) {
        // Another request created the user at the same time.
        await db.query(
            `UPDATE dx_mobile_users
             SET name = COALESCE(?, name), login_count = login_count + 1, last_login_at = NOW()
             WHERE phone = ?`,
            [name, phone]
        );
    }

    const user = await getMobileUser(phone);
    return { user, isNew: true };
};

const normalizeTicketType = (row) => ({
    id: asInt(row.id, 0),
    category_id: asInt(row.category_id, 0),
    label: row.label,
    description: row.description || null,
    original_price: asMoney(row.original_price),
    offer_price: asMoney(row.offer_price),
    loyalty_points: Math.max(0, asInt(row.loyalty_points, 0)),
    persons_count: Math.max(1, asInt(row.persons_count, 1)),
    is_active: asInt(row.is_active, 1),
    sort_order: asInt(row.sort_order, 0),
});

const formatUpsellCta = (partnerName, discount, customLabel) => {
    const custom = String(customLabel || '').trim().slice(0, 150);
    if (custom) {
        return custom;
    }
    const name = String(partnerName || 'ADD-ON').toUpperCase();
    if (discount > 0) {
        const amount = discount % 1 === 0 ? String(discount) : discount.toFixed(2);
        return `ADD ${name} AT ₹${amount} OFF`;
    }
    return `ADD ${name}`;
};

const fetchTicketCatalog = async (includeInactive = false) => {
    let categorySql = `SELECT id, slug, name, tagline, description, image_url, cta_label,
                              is_active, sort_order, upsell_enabled, upsell_ticket_type_id,
                              upsell_discount, upsell_label
                       FROM dx_ticket_categories`;
    if (!includeInactive) {
        categorySql += ' WHERE is_active = 1';
    }
    categorySql += ' ORDER BY sort_order ASC, id ASC';
    const categories = await db.query(categorySql);
    const ids = categories.map((category) => category.id);
    const grouped = new Map();
    if (ids.length) {
        const placeholders = ids.map(() => '?').join(',');
        const typeRows = await db.query(
            `SELECT id, category_id, label, description, original_price, offer_price,
                    loyalty_points, persons_count, is_active, sort_order
             FROM dx_ticket_types
             WHERE category_id IN (${placeholders})
               ${includeInactive ? '' : 'AND is_active = 1'}
             ORDER BY sort_order ASC, id ASC`,
            ids
        );
        typeRows.forEach((row) => {
            if (!grouped.has(row.category_id)) {
                grouped.set(row.category_id, []);
            }
            grouped.get(row.category_id).push(normalizeTicketType(row));
        });
    }

    const upsellTypeIds = [
        ...new Set(
            categories
                .filter((category) => asInt(category.upsell_enabled, 0) === 1 && asInt(category.upsell_ticket_type_id, 0) > 0)
                .map((category) => asInt(category.upsell_ticket_type_id, 0))
        ),
    ];
    const upsellTypeMap = new Map();
    if (upsellTypeIds.length) {
        const placeholders = upsellTypeIds.map(() => '?').join(',');
        const rows = await db.query(
            `SELECT t.id, t.category_id, t.label, t.description, t.original_price, t.offer_price,
                    t.loyalty_points, t.persons_count, t.is_active AS type_active,
                    pc.slug AS partner_slug, pc.name AS partner_name, pc.image_url AS partner_image,
                    pc.is_active AS partner_active
             FROM dx_ticket_types t
             JOIN dx_ticket_categories pc ON pc.id = t.category_id
             WHERE t.id IN (${placeholders})`,
            upsellTypeIds
        );
        rows.forEach((row) => upsellTypeMap.set(asInt(row.id, 0), row));
    }

    return categories.map((category) => {
        const categoryId = asInt(category.id, 0);
        const upsellEnabled = asInt(category.upsell_enabled, 0) === 1;
        const upsellTypeId = asInt(category.upsell_ticket_type_id, 0);
        const upsellRow = upsellEnabled && upsellTypeId > 0 ? upsellTypeMap.get(upsellTypeId) : null;
        let upsell = null;
        if (
            upsellRow &&
            asInt(upsellRow.type_active, 1) === 1 &&
            asInt(upsellRow.partner_active, 1) === 1 &&
            asInt(upsellRow.category_id, 0) !== categoryId
        ) {
            const regularPrice = asMoney(upsellRow.offer_price);
            const upsellDiscount = Math.min(regularPrice, Math.max(0, asMoney(category.upsell_discount)));
            upsell = {
                ticket_type_id: asInt(upsellRow.id, 0),
                category_id: asInt(upsellRow.category_id, 0),
                category_slug: upsellRow.partner_slug,
                category_name: upsellRow.partner_name,
                category_image: upsellRow.partner_image || null,
                ticket_label: upsellRow.label,
                ticket_description: upsellRow.description || null,
                original_price: asMoney(upsellRow.original_price),
                regular_price: regularPrice,
                final_price: asMoney(regularPrice - upsellDiscount),
                discount: upsellDiscount,
                loyalty_points: Math.max(0, asInt(upsellRow.loyalty_points, 0)),
                persons_count: Math.max(1, asInt(upsellRow.persons_count, 1)),
                cta_label: formatUpsellCta(upsellRow.partner_name, upsellDiscount, category.upsell_label),
            };
        }
        return {
            id: categoryId,
            slug: category.slug,
            name: category.name,
            tagline: category.tagline || null,
            description: category.description || null,
            image_url: category.image_url || null,
            cta_label: category.cta_label || null,
            is_active: asInt(category.is_active, 1),
            sort_order: asInt(category.sort_order, 0),
            upsell_enabled: upsellEnabled ? 1 : 0,
            upsell_ticket_type_id: upsellTypeId > 0 ? upsellTypeId : null,
            upsell_discount: asMoney(category.upsell_discount),
            upsell_label: category.upsell_label || null,
            upsell,
            ticket_types: grouped.get(category.id) || [],
        };
    });
};

const fetchBookingItems = async (bookingIds) => {
    if (!bookingIds.length) {
        return {};
    }
    const placeholders = bookingIds.map(() => '?').join(',');
    const rows = await db.query(
        `SELECT booking_id, ticket_type_id, label, original_price, offer_price,
                loyalty_points, quantity, line_total, points_total
         FROM dx_mobile_booking_items
         WHERE booking_id IN (${placeholders})
         ORDER BY id ASC`,
        bookingIds
    );
    const grouped = {};
    rows.forEach((row) => {
        (grouped[row.booking_id] = grouped[row.booking_id] || []).push(row);
    });
    return grouped;
};

const serializeBooking = (row, items = []) => ({
    id: row.booking_code,
    db_id: asInt(row.id, 0),
    booking_code: row.booking_code,
    category_id: row.category_id === null || row.category_id === undefined ? null : asInt(row.category_id, 0),
    category_slug: row.category_slug || null,
    category_name: row.category_name,
    category_image: row.category_image || null,
    title: row.title,
    subtitle: row.subtitle || null,
    date_label: row.date_label,
    slot: row.time_slot,
    people_label: row.people_label,
    ticket_count: asInt(row.ticket_count, 0),
    subtotal: asMoney(row.subtotal),
    discount: asMoney(row.discount),
    total_amount: asMoney(row.total_amount),
    points_earned: Math.max(0, asInt(row.points_earned, 0)),
    points_redeemed: Math.max(0, asInt(row.points_redeemed, 0)),
    status: row.status,
    payment_status: row.payment_status,
    payment_method: row.payment_method || 'online',
    paid_amount: row.paid_amount === null || row.paid_amount === undefined ? null : asMoney(row.paid_amount),
    paid_at: row.paid_at || null,
    used_at: row.used_at || null,
    used_by: row.used_by || null,
    is_used: Boolean(row.used_at),
    created_at: row.created_at,
    items: (items || []).map((item) => ({
        ticket_type_id: item.ticket_type_id === null || item.ticket_type_id === undefined
            ? null
            : asInt(item.ticket_type_id, 0),
        label: item.label,
        original_price: asMoney(item.original_price),
        offer_price: asMoney(item.offer_price),
        loyalty_points: Math.max(0, asInt(item.loyalty_points, 0)),
        quantity: Math.max(1, asInt(item.quantity, 1)),
        line_total: asMoney(item.line_total),
        points_total: Math.max(0, asInt(item.points_total, 0)),
    })),
});

const loadBookingWithItems = async (whereSql, params) => {
    const rows = await db.query(
        `SELECT * FROM dx_mobile_bookings WHERE ${whereSql} ORDER BY id DESC`,
        params
    );
    const itemsByBooking = await fetchBookingItems(rows.map((row) => row.id));
    return rows.map((row) => serializeBooking(row, itemsByBooking[row.id] || []));
};

const finalizeBookingPaid = async (bookingCode, { cfOrderId = null, cfPaymentId = null, paidAmount = null } = {}) => {
    const conn = await db.getConnection();
    let booking = null;
    try {
        await conn.beginTransaction();
        const [rows] = await conn.execute(
            'SELECT * FROM dx_mobile_bookings WHERE booking_code = ? FOR UPDATE',
            [bookingCode]
        );
        booking = rows[0] || null;
        if (!booking) {
            await conn.rollback();
            return null;
        }
        if (booking.payment_status === 'paid') {
            await conn.commit();
            return booking;
        }

        const amount = paidAmount === null || paidAmount === undefined || !Number.isFinite(Number(paidAmount))
            ? asMoney(booking.total_amount)
            : asMoney(paidAmount);

        await conn.execute(
            `UPDATE dx_mobile_bookings
             SET payment_status = 'paid',
                 status = 'confirmed',
                 paid_amount = ?,
                 paid_at = NOW(),
                 cf_order_id = COALESCE(?, cf_order_id),
                 cf_payment_id = COALESCE(?, cf_payment_id)
             WHERE id = ?`,
            [amount, cfOrderId, cfPaymentId, booking.id]
        );

        const redeemed = Math.max(0, asInt(booking.points_redeemed, 0));
        const earned = Math.max(0, asInt(booking.points_earned, 0));
        if (redeemed > 0) {
            await conn.execute(
                `UPDATE dx_mobile_users
                 SET loyalty_points = GREATEST(0, loyalty_points - ?)
                 WHERE phone = ?`,
                [redeemed, booking.user_phone]
            );
        }
        if (earned > 0) {
            await conn.execute(
                `UPDATE dx_mobile_users
                 SET loyalty_points = loyalty_points + ?,
                     total_points_earned = total_points_earned + ?
                 WHERE phone = ?`,
                [earned, earned, booking.user_phone]
            );
        }

        const [userRows] = await conn.execute(
            'SELECT loyalty_points FROM dx_mobile_users WHERE phone = ?',
            [booking.user_phone]
        );
        const balanceAfter = asInt(userRows[0] && userRows[0].loyalty_points, 0);
        if (earned > 0) {
            await conn.execute(
                `INSERT INTO dx_loyalty_ledger
                    (user_phone, kind, points, reference, note, balance_after)
                 VALUES (?, 'booking_earned', ?, ?, ?, ?)`,
                [booking.user_phone, earned, booking.booking_code, `${booking.title} booking reward`, balanceAfter]
            );
        }
        if (redeemed > 0) {
            await conn.execute(
                `INSERT INTO dx_loyalty_ledger
                    (user_phone, kind, points, reference, note, balance_after)
                 VALUES (?, 'booking_redeemed', ?, ?, ?, ?)`,
                [booking.user_phone, -redeemed, booking.booking_code, `${booking.title} booking discount`, balanceAfter]
            );
        }

        await conn.commit();
        return {
            ...booking,
            payment_status: 'paid',
            status: 'confirmed',
            paid_amount: amount,
            cf_payment_id: cfPaymentId || booking.cf_payment_id,
        };
    } catch (error) {
        await conn.rollback().catch(() => {});
        throw error;
    } finally {
        conn.release();
    }
};

const markBookingFailed = async (bookingCode, { cfOrderId = null, cfPaymentId = null } = {}) => {
    const rows = await db.query(
        'SELECT id, payment_status FROM dx_mobile_bookings WHERE booking_code = ?',
        [bookingCode]
    );
    if (!rows.length) {
        return false;
    }
    await db.query(
        `UPDATE dx_mobile_bookings
         SET payment_status = 'failed',
             status = 'failed',
             cf_order_id = COALESCE(?, cf_order_id),
             cf_payment_id = COALESCE(?, cf_payment_id)
         WHERE booking_code = ? AND payment_status = 'unpaid'`,
        [cfOrderId, cfPaymentId, bookingCode]
    );
    return true;
};

const reconcileBookingPayment = async (booking) => {
    if (booking.payment_status === 'paid' || !cashfreeConfigured) {
        return;
    }
    try {
        const cfOrder = await fetchCashfreeOrder(booking.booking_code);
        if (cfOrder.order_status === 'PAID') {
            await finalizeBookingPaid(booking.booking_code, {
                cfOrderId: cfOrder.cf_order_id || null,
                paidAmount: cfOrder.order_amount ?? booking.total_amount,
            });
        } else if (['EXPIRED', 'TERMINATED'].includes(cfOrder.order_status) && booking.payment_status === 'unpaid') {
            await markBookingFailed(booking.booking_code, {
                cfOrderId: cfOrder.cf_order_id || null,
            });
        }
    } catch (error) {
        if (error.status !== 404) {
            console.error('Cashfree booking status error:', error.message);
        }
    }
};

// ---------------------------------------------------------------------------
// Public endpoints used by the DimensionXSmartConnect mobile app.
// The app signs in with a mobile number only, so these are keyed by phone.
// ---------------------------------------------------------------------------

// @route   POST /api/mobile/users/register
// @desc    Record a mobile user on login; new users receive signup loyalty points
router.post('/users/register', async (req, res) => {
    try {
        const phone = normalizePhone(req.body.phone);
        if (!phone) {
            return res.status(400).json({ success: false, message: 'A valid phone number is required' });
        }
        const name = req.body.name ? String(req.body.name).trim().slice(0, 150) : null;
        const { user, isNew } = await ensureMobileUser(phone, name, { touchLogin: true });

        res.json({
            success: true,
            data: {
                ...user,
                is_new: isNew,
            },
        });
    } catch (error) {
        console.error('Mobile register error:', error);
        res.status(500).json({ success: false, message: 'Could not record the mobile user' });
    }
});

// @route   GET /api/mobile/users/me?phone=
// @desc    Loyalty points and profile for a signed-in mobile user
router.get('/users/me', async (req, res) => {
    try {
        const phone = normalizePhone(req.query.phone);
        if (!phone) {
            return res.status(400).json({ success: false, message: 'A valid phone number is required' });
        }
        const user = await getMobileUser(phone);
        if (!user) {
            return res.status(404).json({ success: false, message: 'Mobile user not found' });
        }
        res.json({ success: true, data: user });
    } catch (error) {
        console.error('Mobile user profile error:', error);
        res.status(500).json({ success: false, message: 'Could not load the mobile user' });
    }
});

// @route   PUT /api/mobile/users/me
// @desc    Update the signed-in user's name, email, date of birth and city
router.put('/users/me', async (req, res) => {
    try {
        const phone = normalizePhone(req.body.phone);
        if (!phone) {
            return res.status(400).json({ success: false, message: 'A valid phone number is required' });
        }
        const existing = await getMobileUser(phone);
        if (!existing) {
            return res.status(404).json({ success: false, message: 'Mobile user not found' });
        }
        const name = String(req.body.name || '').trim().slice(0, 150);
        if (!name) {
            return res.status(400).json({ success: false, message: 'Please enter your full name' });
        }
        const email = req.body.email ? String(req.body.email).trim().slice(0, 190) : null;
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ success: false, message: 'Please enter a valid email address' });
        }
        const dobParsed = parseDobForDb(req.body.dob);
        if (dobParsed.error) {
            return res.status(400).json({ success: false, message: dobParsed.error });
        }
        const city = req.body.city ? String(req.body.city).trim().slice(0, 120) : null;
        await db.query(
            `UPDATE dx_mobile_users
             SET name = ?, email = ?, dob = ?, city = ?
             WHERE phone = ?`,
            [name, email, dobParsed.value, city, phone]
        );
        const user = await getMobileUser(phone);
        res.json({ success: true, data: user, message: 'Profile updated' });
    } catch (error) {
        console.error('Update mobile user profile error:', error);
        res.status(500).json({ success: false, message: 'Could not update your profile' });
    }
});

// @route   GET /api/mobile/settings
router.get('/settings', async (req, res) => {
    try {
        const settings = await loadMobileSettings();
        res.json({ success: true, data: settings });
    } catch (error) {
        console.error('Mobile settings error:', error);
        res.status(500).json({ success: false, message: 'Could not load mobile settings' });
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
        await ensureCouponOfferSchema();
        const rows = await db.query(
            `SELECT *
             FROM dx_offers
             WHERE is_active = 1
             ORDER BY sort_order ASC, id DESC`
        );
        res.json({ success: true, data: rows.map(serializeOffer) });
    } catch (error) {
        console.error('Mobile offers error:', error);
        res.status(500).json({ success: false, message: 'Could not load offers' });
    }
});

// @route   POST /api/mobile/offers/validate-coupon
// @desc    Validate a coupon code offer and calculate its discount for a checkout
router.post('/offers/validate-coupon', async (req, res) => {
    try {
        const amount = asMoney(req.body.amount);
        if (amount <= 0) {
            return res.status(400).json({ success: false, message: 'Amount must be greater than zero' });
        }
        const result = await validateCouponForScope(
            req.body.coupon_code !== undefined ? req.body.coupon_code : req.body.code,
            req.body.scope || 'all',
            amount
        );
        if (result.error) {
            return res.status(400).json({ success: false, message: result.error });
        }
        res.json({
            success: true,
            data: {
                coupon_code: result.code,
                offer_id: asInt(result.offer.id, 0),
                title: result.offer.title,
                scope: result.scope,
                discount_type: result.discount_type,
                discount_value: result.discount_value,
                discount: result.discount,
                valid_from: result.offer.valid_from || null,
                valid_until: result.offer.valid_until || null,
            },
        });
    } catch (error) {
        console.error('Validate coupon error:', error);
        res.status(500).json({ success: false, message: 'Could not validate the coupon code' });
    }
});

// @route   POST /api/mobile/offers/:id/checkout
// @desc    Buy a ticket coupon offer via Cashfree; issues a unique offline-verifiable code after payment.
router.post('/offers/:id/checkout', async (req, res) => {
    try {
        const phone = normalizePhone(req.body.phone);
        if (!phone) {
            return res.status(400).json({ success: false, message: 'A valid phone number is required' });
        }
        const offerId = asInt(req.params.id, 0);
        if (offerId <= 0) {
            return res.status(400).json({ success: false, message: 'Offer not found' });
        }
        const offerRows = await db.query(
            'SELECT * FROM dx_offers WHERE id = ? AND is_active = 1',
            [offerId]
        );
        if (!offerRows.length) {
            return res.status(404).json({ success: false, message: 'This offer is no longer available' });
        }
        const offer = offerRows[0];
        if ((offer.offer_kind || 'promo') !== 'coupon') {
            return res.status(400).json({ success: false, message: 'This offer is not a ticket coupon offer' });
        }
        const discountAmount = asMoney(offer.discount_amount);
        if (discountAmount <= 0) {
            return res.status(400).json({ success: false, message: 'This offer is not available right now' });
        }
        const validFromValue = normalizeDateTimeInput(offer.valid_from);
        const validUntilValue = normalizeDateTimeInput(offer.valid_until);
        const nowMinutes = Math.floor(Date.now() / 60000);
        const validFromMin = istDateTimeToEpochMinutes(validFromValue);
        const validUntilMin = istDateTimeToEpochMinutes(validUntilValue);
        if (validUntilMin === null) {
            return res.status(409).json({ success: false, message: 'This offer has not been configured with a validity date' });
        }
        if (validFromMin !== null && nowMinutes < validFromMin) {
            return res.status(400).json({ success: false, message: 'This offer is not active yet' });
        }
        if (nowMinutes > validUntilMin) {
            return res.status(400).json({ success: false, message: 'This offer has expired' });
        }

        const purchasePrice = Math.max(0, asMoney(offer.purchase_price));
        if (purchasePrice > 0 && !cashfreeConfigured) {
            return res.status(503).json({ success: false, message: 'Online payments are not available right now' });
        }

        const requestedName = req.body.name
            ? String(req.body.name).trim().slice(0, 150)
            : null;
        const ensuredUser = await ensureMobileUser(phone, requestedName, { touchLogin: false });
        const name = requestedName || (ensuredUser.user && ensuredUser.user.name) || null;

        const scope = COUPON_SCOPES.includes(String(offer.coupon_scope || '').toLowerCase())
            ? String(offer.coupon_scope).toLowerCase()
            : 'all';
        const orderCode = purchasePrice > 0
            ? `DXC${Date.now().toString(36).toUpperCase()}${crypto.randomBytes(3).toString('hex').toUpperCase()}`
            : null;

        await ensureTicketCouponTable();
        const conn = await db.getConnection();
        let couponId;
        try {
            await conn.beginTransaction();
            const [header] = await conn.execute(
                `INSERT INTO dx_ticket_coupons
                    (offer_id, offer_title, offer_image_url, user_phone, user_name, coupon_scope,
                     discount_amount, purchase_price, valid_from, valid_until, order_code,
                     payment_status, status, paid_amount, paid_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${purchasePrice > 0 ? 'NULL' : 'NOW()'})`,
                [
                    offer.id,
                    offer.title,
                    offer.image_url || null,
                    phone,
                    name || null,
                    scope,
                    discountAmount,
                    purchasePrice,
                    validFromValue,
                    validUntilValue,
                    orderCode,
                    purchasePrice > 0 ? 'unpaid' : 'paid',
                    purchasePrice > 0 ? 'pending' : 'issued',
                    0,
                ]
            );
            couponId = header.insertId;
            if (purchasePrice <= 0) {
                const code = generateTicketCouponCode({
                    serial: couponId,
                    scope,
                    discountAmount,
                    validFrom: validFromMin === null ? nowMinutes : validFromMin,
                    validUntil: validUntilMin,
                });
                await conn.execute(
                    'UPDATE dx_ticket_coupons SET coupon_code = ? WHERE id = ?',
                    [code, couponId]
                );
            }
            await conn.commit();
        } catch (error) {
            await conn.rollback().catch(() => {});
            throw error;
        } finally {
            conn.release();
        }

        if (purchasePrice <= 0) {
            const rows = await db.query('SELECT * FROM dx_ticket_coupons WHERE id = ?', [couponId]);
            return res.status(201).json({
                success: true,
                data: {
                    ...serializeTicketCoupon(rows[0]),
                    payment_session_id: null,
                    cashfree_env: null,
                },
            });
        }

        let payment;
        try {
            payment = await ensureCashfreePayment({
                orderCode,
                amount: purchasePrice,
                phone,
                name,
            });
        } catch (error) {
            console.error('Cashfree coupon create error:', error.message);
            await markTicketCouponFailed(orderCode);
            const status = error.status === 409 ? 409 : 502;
            return res.status(status).json({
                success: false,
                message: status === 409 ? error.message : 'Could not start the online payment',
            });
        }

        await db.query(
            `UPDATE dx_ticket_coupons
             SET cf_payment_session = ?, cf_order_id = COALESCE(?, cf_order_id)
             WHERE id = ?`,
            [payment.sessionId, payment.cfOrderId, couponId]
        );
        const rows = await db.query('SELECT * FROM dx_ticket_coupons WHERE id = ?', [couponId]);
        res.status(201).json({
            success: true,
            data: {
                ...serializeTicketCoupon(rows[0]),
                payment_session_id: payment.sessionId,
                cashfree_env: CASHFREE_SESSION_ENV,
            },
        });
    } catch (error) {
        console.error('Coupon offer checkout error:', error && error.stack ? error.stack : error);
        res.status(500).json({ success: false, message: 'Could not start the offer payment' });
    }
});

// @route   GET /api/mobile/offers/coupons?phone=
// @desc    Ticket coupon codes purchased by a mobile user
router.get('/offers/coupons', async (req, res) => {
    try {
        const phone = normalizePhone(req.query.phone);
        if (!phone) {
            return res.status(400).json({ success: false, message: 'A valid phone number is required' });
        }
        await ensureTicketCouponTable();
        const rows = await db.query(
            `SELECT * FROM dx_ticket_coupons
             WHERE user_phone = ? AND payment_status = 'paid' AND coupon_code IS NOT NULL
             ORDER BY id DESC`,
            [phone]
        );
        res.json({ success: true, data: rows.map(serializeTicketCoupon) });
    } catch (error) {
        console.error('Mobile coupons error:', error);
        res.status(500).json({ success: false, message: 'Could not load coupon codes' });
    }
});

// @route   GET /api/mobile/offers/coupons/:id/payment?phone=
// @desc    Payment status for a ticket coupon purchase (reconciles with Cashfree on demand)
router.get('/offers/coupons/:id/payment', async (req, res) => {
    try {
        const phone = normalizePhone(req.query.phone);
        const id = asInt(req.params.id, 0);
        if (!phone || id <= 0) {
            return res.status(400).json({ success: false, message: 'A valid phone number is required' });
        }
        await ensureTicketCouponTable();
        let coupon = await loadTicketCouponById(id, phone);
        if (!coupon) {
            return res.status(404).json({ success: false, message: 'Coupon purchase not found' });
        }
        await reconcileTicketCouponPayment(coupon);
        coupon = await loadTicketCouponById(id, phone);
        res.json({ success: true, data: serializeTicketCoupon(coupon) });
    } catch (error) {
        console.error('Mobile coupon payment status error:', error);
        res.status(500).json({ success: false, message: 'Could not load payment status' });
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
        await ensureProductMediaSchema();
        const params = [];
        let sql = `SELECT p.id, p.category_id, p.name, p.description, p.image_url, p.image_urls,
                          p.mrp, p.offer_price, p.stock_qty, p.is_highlighted, c.name AS category_name
                   FROM dx_products p
                   LEFT JOIN dx_categories c ON c.id = p.category_id
                   WHERE p.is_active = 1`;
        const categoryId = asInt(req.query.category_id, 0);
        if (categoryId > 0) {
            sql += ' AND p.category_id = ?';
            params.push(categoryId);
        }
        sql += ' ORDER BY p.is_highlighted DESC, p.id DESC';

        const rows = await db.query(sql, params);
        res.json({ success: true, data: rows.map(serializeProductRow) });
    } catch (error) {
        console.error('Mobile products error:', error);
        res.status(500).json({ success: false, message: 'Could not load products' });
    }
});

// @route   GET /api/mobile/tickets
// @desc    Active ticket categories with their pricing tiers and mobile settings
router.get('/tickets', async (req, res) => {
    try {
        const [categories, settings] = await Promise.all([
            fetchTicketCatalog(false),
            loadMobileSettings(),
        ]);
        res.json({ success: true, data: { categories, settings } });
    } catch (error) {
        console.error('Mobile tickets error:', error);
        res.status(500).json({ success: false, message: 'Could not load tickets' });
    }
});

// @route   POST /api/mobile/bookings/checkout
// @desc    Create a pending booking + Cashfree order. Booking is only confirmed on payment success.
router.post('/bookings/checkout', async (req, res) => {
    try {
        const phone = normalizePhone(req.body.phone);
        if (!phone) {
            return res.status(400).json({ success: false, message: 'A valid phone number is required' });
        }
        if (!cashfreeConfigured) {
            return res.status(503).json({ success: false, message: 'Online payments are not available right now' });
        }
        await ensureCouponOfferSchema();

        const categoryId = asInt(req.body.category_id, 0);
        const requestedItems = Array.isArray(req.body.items) ? req.body.items : [];
        const quantities = new Map();
        requestedItems.forEach((item) => {
            const typeId = asInt(item.ticket_type_id, 0);
            const qty = Math.max(0, Math.min(50, asInt(item.quantity, 0)));
            if (typeId > 0 && qty > 0) {
                quantities.set(typeId, (quantities.get(typeId) || 0) + qty);
            }
        });
        if (categoryId <= 0 || quantities.size === 0) {
            return res.status(400).json({ success: false, message: 'Select at least one ticket' });
        }

        const categoryRows = await db.query(
            `SELECT id, slug, name, tagline, description, image_url, cta_label,
                    upsell_enabled, upsell_ticket_type_id, upsell_discount, upsell_label
             FROM dx_ticket_categories
             WHERE id = ? AND is_active = 1`,
            [categoryId]
        );
        if (!categoryRows.length) {
            return res.status(404).json({ success: false, message: 'This ticket category is not available' });
        }
        const category = categoryRows[0];

        const typeIds = [...quantities.keys()];
        const placeholders = typeIds.map(() => '?').join(',');
        const typeRows = await db.query(
            `SELECT id, category_id, label, original_price, offer_price, loyalty_points, persons_count
             FROM dx_ticket_types
             WHERE id IN (${placeholders}) AND category_id = ? AND is_active = 1`,
            [...typeIds, categoryId]
        );
        const typeMap = new Map(typeRows.map((row) => [asInt(row.id, 0), row]));

        let subtotal = 0;
        let pointsEarned = 0;
        let ticketCount = 0;
        const lines = [];
        typeIds.forEach((typeId) => {
            const type = typeMap.get(typeId);
            if (!type) {
                return;
            }
            const quantity = quantities.get(typeId);
            const offerPrice = asMoney(type.offer_price);
            const originalPrice = asMoney(type.original_price);
            const unitPoints = Math.max(0, asInt(type.loyalty_points, 0));
            const lineTotal = asMoney(offerPrice * quantity);
            const pointsTotal = unitPoints * quantity;
            const persons = Math.max(1, asInt(type.persons_count, 1));
            subtotal = asMoney(subtotal + lineTotal);
            pointsEarned += pointsTotal;
            ticketCount += quantity * persons;
            lines.push({
                ticket_type_id: typeId,
                label: type.label,
                original_price: originalPrice,
                offer_price: offerPrice,
                loyalty_points: unitPoints,
                quantity,
                line_total: lineTotal,
                points_total: pointsTotal,
            });
        });
        if (!lines.length || subtotal <= 0) {
            return res.status(400).json({ success: false, message: 'No valid tickets selected' });
        }

        if (req.body.include_upsell === true) {
            const upsellTypeId = asInt(category.upsell_ticket_type_id, 0);
            const upsellEnabled = asInt(category.upsell_enabled, 0) === 1;
            if (!upsellEnabled || upsellTypeId <= 0) {
                return res.status(400).json({ success: false, message: 'The add-on offer is not available' });
            }
            const upsellRows = await db.query(
                `SELECT t.id, t.category_id, t.label, t.original_price, t.offer_price,
                        t.loyalty_points, t.persons_count, pc.name AS partner_name
                 FROM dx_ticket_types t
                 JOIN dx_ticket_categories pc ON pc.id = t.category_id
                 WHERE t.id = ? AND t.is_active = 1 AND pc.is_active = 1 AND t.category_id <> ?`,
                [upsellTypeId, categoryId]
            );
            if (!upsellRows.length) {
                return res.status(400).json({ success: false, message: 'The add-on offer is no longer available' });
            }
            const upsellRow = upsellRows[0];
            const regularPrice = asMoney(upsellRow.offer_price);
            const upsellDiscount = Math.min(regularPrice, Math.max(0, asMoney(category.upsell_discount)));
            const finalPrice = asMoney(regularPrice - upsellDiscount);
            const unitPoints = Math.max(0, asInt(upsellRow.loyalty_points, 0));
            const persons = Math.max(1, asInt(upsellRow.persons_count, 1));
            subtotal = asMoney(subtotal + finalPrice);
            pointsEarned += unitPoints;
            ticketCount += persons;
            lines.push({
                ticket_type_id: asInt(upsellRow.id, 0),
                label: `${upsellRow.partner_name} • ${upsellRow.label} (Add-on)`.slice(0, 120),
                original_price: asMoney(upsellRow.original_price),
                offer_price: finalPrice,
                loyalty_points: unitPoints,
                quantity: 1,
                line_total: finalPrice,
                points_total: unitPoints,
            });
        }

        const dateLabel = String(req.body.date_label || '').trim().slice(0, 60);
        const slot = String(req.body.slot || '').trim().slice(0, 80);
        if (!dateLabel || !slot) {
            return res.status(400).json({ success: false, message: 'Select a date and time slot' });
        }

        const name = req.body.name
            ? String(req.body.name).trim().slice(0, 150)
            : (await ensureMobileUser(phone, null, { touchLogin: false })).user.name;
        const { user } = await ensureMobileUser(phone, name || null, { touchLogin: false });

        const couponCodeRaw = req.body.coupon_code || req.body.couponCode || '';
        let couponDiscount = 0;
        let appliedCouponCode = null;
        if (normalizeCouponCode(couponCodeRaw)) {
            const bookingScope = resolveOfferScopeForCategory(category.slug, category.name);
            const applied = await validateCouponForScope(couponCodeRaw, bookingScope, subtotal);
            if (applied.error) {
                return res.status(400).json({ success: false, message: applied.error });
            }
            couponDiscount = applied.discount;
            appliedCouponCode = applied.code;
        }
        const subtotalAfterCoupon = asMoney(Math.max(0, subtotal - couponDiscount));

        const settings = await loadMobileSettings();
        const rate = settings.points_per_rupee;
        let discount = 0;
        let pointsRedeemed = 0;
        if (req.body.redeem_points === true && Math.max(0, asInt(user.loyalty_points, 0)) > 0) {
            const reservedRows = await db.query(
                `SELECT COALESCE(SUM(points_redeemed), 0) AS reserved
                 FROM dx_mobile_bookings
                 WHERE user_phone = ? AND payment_status = 'unpaid' AND status = 'pending'
                   AND created_at > DATE_SUB(NOW(), INTERVAL 30 MINUTE)`,
                [phone]
            );
            const reserved = asInt(reservedRows[0] && reservedRows[0].reserved, 0);
            const usable = Math.max(0, asInt(user.loyalty_points, 0) - reserved);
            const maxDiscount = Math.max(0, Math.floor(subtotalAfterCoupon - 1));
            const maxByPoints = Math.floor(usable / rate);
            discount = Math.min(maxDiscount, maxByPoints);
            pointsRedeemed = Math.round(discount * rate);
        }
        const payable = asMoney(subtotalAfterCoupon - discount);
        if (payable <= 0) {
            return res.status(400).json({ success: false, message: 'Could not calculate the payable amount' });
        }

        const peopleLabel = lines
            .map((line) => `${line.quantity} × ${line.label}`)
            .join(', ')
            .slice(0, 300);
        const title = category.name;
        const subtitle = (category.tagline || category.description || category.name || '').slice(0, 300);

        const tempCode = `T${Date.now()}${Math.floor(Math.random() * 1000)}`;
        const conn = await db.getConnection();
        let bookingId;
        let bookingCode;
        try {
            await conn.beginTransaction();
            const [header] = await conn.execute(
                `INSERT INTO dx_mobile_bookings
                    (booking_code, user_phone, user_name, category_id, category_slug, category_name,
                     category_image, title, subtitle, date_label, time_slot, people_label, ticket_count,
                     subtotal, coupon_code, coupon_discount, discount, total_amount, points_earned, points_redeemed, status, payment_method, payment_status)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'online', 'unpaid')`,
                [
                    tempCode, phone, name, category.id, category.slug, category.name,
                    category.image_url || null, title, subtitle, dateLabel, slot, peopleLabel, ticketCount,
                    subtotal, appliedCouponCode, couponDiscount, discount, payable, pointsEarned, pointsRedeemed,
                ]
            );
            bookingId = header.insertId;
            bookingCode = `DXB${String(bookingId).padStart(8, '0')}`;
            await conn.execute('UPDATE dx_mobile_bookings SET booking_code = ? WHERE id = ?', [bookingCode, bookingId]);

            for (const line of lines) {
                await conn.execute(
                    `INSERT INTO dx_mobile_booking_items
                        (booking_id, ticket_type_id, label, original_price, offer_price, loyalty_points,
                         quantity, line_total, points_total)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [
                        bookingId, line.ticket_type_id, line.label, line.original_price, line.offer_price,
                        line.loyalty_points, line.quantity, line.line_total, line.points_total,
                    ]
                );
            }
            await conn.commit();
        } catch (error) {
            await conn.rollback().catch(() => {});
            throw error;
        } finally {
            conn.release();
        }

        let payment;
        try {
            payment = await ensureCashfreePayment({
                orderCode: bookingCode,
                amount: payable,
                phone,
                name,
            });
        } catch (error) {
            console.error('Cashfree booking create error:', error.message);
            await markBookingFailed(bookingCode);
            const status = error.status === 409 ? 409 : 502;
            return res.status(status).json({
                success: false,
                message: status === 409 ? error.message : 'Could not start the online payment',
            });
        }

        await db.query(
            `UPDATE dx_mobile_bookings
             SET cf_payment_session = ?, cf_order_id = COALESCE(?, cf_order_id)
             WHERE id = ?`,
            [payment.sessionId, payment.cfOrderId, bookingId]
        );

        const [booking] = await loadBookingWithItems('booking_code = ?', [bookingCode]);
        res.status(201).json({
            success: true,
            data: {
                ...booking,
                payment_session_id: payment.sessionId,
                cashfree_env: CASHFREE_SESSION_ENV,
            },
        });
    } catch (error) {
        console.error('Mobile booking checkout error:', error);
        res.status(500).json({ success: false, message: 'Could not start the booking payment' });
    }
});

// @route   GET /api/mobile/bookings?phone=
// @desc    Confirmed (paid) bookings for a mobile user
router.get('/bookings', async (req, res) => {
    try {
        const phone = normalizePhone(req.query.phone);
        if (!phone) {
            return res.status(400).json({ success: false, message: 'A valid phone number is required' });
        }
        const bookings = await loadBookingWithItems(
            `user_phone = ? AND payment_status = 'paid' AND status = 'confirmed'`,
            [phone]
        );
        res.json({ success: true, data: bookings });
    } catch (error) {
        console.error('Mobile bookings error:', error);
        res.status(500).json({ success: false, message: 'Could not load bookings' });
    }
});

// @route   GET /api/mobile/bookings/:id/payment?phone=
// @desc    Payment status for a booking (reconciles with Cashfree on demand)
router.get('/bookings/:id/payment', async (req, res) => {
    try {
        const phone = normalizePhone(req.query.phone);
        const rawId = String(req.params.id || '').trim();
        if (!phone || !rawId) {
            return res.status(400).json({ success: false, message: 'A valid phone number is required' });
        }
        const numericId = asInt(rawId, 0);
        const rows = numericId > 0
            ? await db.query(
                'SELECT * FROM dx_mobile_bookings WHERE id = ? AND user_phone = ?',
                [numericId, phone]
            )
            : await db.query(
                'SELECT * FROM dx_mobile_bookings WHERE booking_code = ? AND user_phone = ?',
                [rawId.toUpperCase(), phone]
            );
        if (!rows.length) {
            return res.status(404).json({ success: false, message: 'Booking not found' });
        }
        await reconcileBookingPayment(rows[0]);
        const bookingId = asInt(rows[0].id, 0);
        const [booking] = await loadBookingWithItems('id = ? AND user_phone = ?', [bookingId, phone]);
        res.json({ success: true, data: booking });
    } catch (error) {
        console.error('Mobile booking payment status error:', error);
        res.status(500).json({ success: false, message: 'Could not load payment status' });
    }
});

// @route   POST /api/mobile/bookings/:id/use
// @desc    Operator action: mark a confirmed paid booking ticket as used
router.post('/bookings/:id/use', async (req, res) => {
    try {
        const phone = normalizePhone(req.body.phone || req.query.phone);
        const rawId = String(req.params.id || '').trim();
        if (!phone || !rawId) {
            return res.status(400).json({ success: false, message: 'A valid phone number is required' });
        }
        const numericId = asInt(rawId, 0);
        const rows = numericId > 0
            ? await db.query(
                'SELECT * FROM dx_mobile_bookings WHERE id = ? AND user_phone = ?',
                [numericId, phone]
            )
            : await db.query(
                'SELECT * FROM dx_mobile_bookings WHERE booking_code = ? AND user_phone = ?',
                [rawId.toUpperCase(), phone]
            );
        if (!rows.length) {
            return res.status(404).json({ success: false, message: 'Booking not found' });
        }
        const booking = rows[0];
        if (booking.payment_status !== 'paid' || booking.status !== 'confirmed') {
            return res.status(400).json({
                success: false,
                message: 'Only confirmed paid bookings can be marked as used',
            });
        }
        if (booking.used_at) {
            return res.status(409).json({
                success: false,
                message: 'This ticket has already been used',
            });
        }
        const usedBy = req.body.used_by
            ? String(req.body.used_by).trim().slice(0, 120)
            : null;
        await db.query(
            `UPDATE dx_mobile_bookings
             SET used_at = NOW(), used_by = ?
             WHERE id = ? AND used_at IS NULL`,
            [usedBy, booking.id]
        );
        const [updated] = await loadBookingWithItems('id = ? AND user_phone = ?', [booking.id, phone]);
        res.json({ success: true, data: updated });
    } catch (error) {
        console.error('Mobile booking use error:', error);
        res.status(500).json({ success: false, message: 'Could not mark the ticket as used' });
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
        await ensureCouponOfferSchema();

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

        const couponCodeRaw = req.body.coupon_code || req.body.couponCode || '';
        let couponDiscount = 0;
        let appliedCouponCode = null;
        if (normalizeCouponCode(couponCodeRaw)) {
            const applied = await validateCouponForScope(couponCodeRaw, 'store', total);
            if (applied.error) {
                return res.status(400).json({ success: false, message: applied.error });
            }
            couponDiscount = applied.discount;
            appliedCouponCode = applied.code;
        }
        const subtotal = total;
        const payable = asMoney(Math.max(0, total - couponDiscount));

        const tempCode = `T${Date.now()}${Math.floor(Math.random() * 1000)}`;
        const conn = await db.getConnection();
        let orderId;
        let orderCode;
        try {
            await conn.beginTransaction();

            const [header] = await conn.execute(
                `INSERT INTO dx_orders
                    (order_code, user_phone, user_name, address, latitude, longitude, total_amount,
                     coupon_code, coupon_discount, status, notes, payment_method, payment_status)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'placed', ?, ?, 'unpaid')`,
                [tempCode, phone, name, address, Number.isFinite(latitude) ? latitude : null,
                    Number.isFinite(longitude) ? longitude : null, payable,
                    appliedCouponCode, couponDiscount, notes, paymentMethod]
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
                        amount: payable,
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

        await notifyOrderWhatsApp({ name, phone, orderCode, lines, total: payable });

        res.status(201).json({
            success: true,
            data: {
                id: orderId,
                order_code: orderCode,
                subtotal,
                coupon_code: appliedCouponCode,
                coupon_discount: couponDiscount,
                total_amount: payable,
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
            const booking = await finalizeBookingPaid(orderCode, {
                cfOrderId: order.cf_order_id || null,
                cfPaymentId: payment.cf_payment_id || null,
                paidAmount: payment.payment_amount ?? order.order_amount,
            });
            const coupon = booking
                ? null
                : await finalizeTicketCouponPaid(orderCode, {
                    cfOrderId: order.cf_order_id || null,
                    cfPaymentId: payment.cf_payment_id || null,
                    paidAmount: payment.payment_amount ?? order.order_amount,
                });
            if (!booking && !coupon) {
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
            }
        } else if (payload.type === 'PAYMENT_FAILED_WEBHOOK' || paymentStatus === 'FAILED') {
            const bookingFailed = await markBookingFailed(orderCode, {
                cfOrderId: order.cf_order_id || null,
                cfPaymentId: payment.cf_payment_id || null,
            });
            const couponFailed = bookingFailed
                ? false
                : await markTicketCouponFailed(orderCode, {
                    cfOrderId: order.cf_order_id || null,
                    cfPaymentId: payment.cf_payment_id || null,
                });
            if (!bookingFailed && !couponFailed) {
                await db.query(
                    `UPDATE dx_orders
                     SET payment_status = 'failed',
                         cf_order_id = COALESCE(?, cf_order_id),
                         cf_payment_id = COALESCE(?, cf_payment_id)
                     WHERE order_code = ? AND payment_status = 'unpaid'`,
                    [order.cf_order_id || null, payment.cf_payment_id || null, orderCode]
                );
            }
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
        let sql = `SELECT u.id, u.phone, u.name, u.first_seen_at, u.last_login_at, u.login_count,
                          u.loyalty_points, u.total_points_earned,
                          (SELECT COUNT(*) FROM dx_mobile_bookings b
                            WHERE b.user_phone = u.phone AND b.payment_status = 'paid' AND b.status = 'confirmed') AS bookings_count,
                          (SELECT COALESCE(SUM(b.total_amount), 0) FROM dx_mobile_bookings b
                            WHERE b.user_phone = u.phone AND b.payment_status = 'paid' AND b.status = 'confirmed') AS total_spent
                   FROM dx_mobile_users u`;
        const q = String(req.query.q || '').trim();
        if (q) {
            sql += ' WHERE u.phone LIKE ? OR u.name LIKE ?';
            params.push(`%${q}%`, `%${q}%`);
        }
        sql += ' ORDER BY u.last_login_at DESC LIMIT 500';

        const rows = await db.query(sql, params);
        res.json({
            success: true,
            data: rows.map((row) => ({
                ...row,
                loyalty_points: asInt(row.loyalty_points, 0),
                total_points_earned: asInt(row.total_points_earned, 0),
                bookings_count: asInt(row.bookings_count, 0),
                total_spent: asMoney(row.total_spent),
            })),
        });
    } catch (error) {
        console.error('Admin mobile users error:', error);
        res.status(500).json({ success: false, message: 'Could not load mobile users' });
    }
});

// Mobile general settings ------------------------------------------------------
router.get('/admin/settings', requireAdmin, async (req, res) => {
    try {
        const settings = await loadMobileSettings();
        res.json({ success: true, data: settings });
    } catch (error) {
        console.error('Admin mobile settings error:', error);
        res.status(500).json({ success: false, message: 'Could not load mobile settings' });
    }
});

router.put('/admin/settings', requireAdmin, async (req, res) => {
    try {
        const signupPoints = asInt(req.body.signup_loyalty_points, -1);
        const rate = Number(req.body.points_per_rupee);
        if (signupPoints < 0) {
            return res.status(400).json({ success: false, message: 'Signup loyalty points must be 0 or more' });
        }
        if (!Number.isFinite(rate) || rate <= 0) {
            return res.status(400).json({ success: false, message: 'Points per rupee must be greater than 0' });
        }

        const current = await loadMobileSettings();
        const robozoneEnabled =
            req.body.robozone_enabled === undefined
                ? (current.robozone_enabled ? 1 : 0)
                : asBool(req.body.robozone_enabled);
        const robozoneCategoryId = asInt(req.body.robozone_category_id, 0);
        const freePlayHomeEnabled =
            req.body.free_play_home_enabled === undefined
                ? (current.free_play_home_enabled ? 1 : 0)
                : asBool(req.body.free_play_home_enabled);
        const latestVersionCode =
            req.body.app_latest_version_code === undefined
                ? asInt(current.app_latest_version_code, 0)
                : Math.max(0, asInt(req.body.app_latest_version_code, 0));
        const latestVersionName =
            req.body.app_latest_version_name === undefined
                ? current.app_latest_version_name
                : (String(req.body.app_latest_version_name || '').trim().slice(0, 30) || null);
        const updateUrl =
            req.body.app_update_url === undefined
                ? current.app_update_url
                : (String(req.body.app_update_url || '').trim().slice(0, 500) || null);
        const updateMessage =
            req.body.app_update_message === undefined
                ? current.app_update_message
                : (String(req.body.app_update_message || '').trim().slice(0, 300) || null);

        await db.query(
            `INSERT INTO dx_mobile_settings
                (id, signup_loyalty_points, points_per_rupee, robozone_enabled,
                 robozone_badge, robozone_title, robozone_subtitle, robozone_image_url,
                 robozone_cta_label, robozone_category_id, free_play_home_enabled,
                 app_latest_version_code, app_latest_version_name, app_update_url, app_update_message)
             VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                signup_loyalty_points = VALUES(signup_loyalty_points),
                points_per_rupee = VALUES(points_per_rupee),
                robozone_enabled = VALUES(robozone_enabled),
                robozone_badge = VALUES(robozone_badge),
                robozone_title = VALUES(robozone_title),
                robozone_subtitle = VALUES(robozone_subtitle),
                robozone_image_url = VALUES(robozone_image_url),
                robozone_cta_label = VALUES(robozone_cta_label),
                robozone_category_id = VALUES(robozone_category_id),
                free_play_home_enabled = VALUES(free_play_home_enabled),
                app_latest_version_code = VALUES(app_latest_version_code),
                app_latest_version_name = VALUES(app_latest_version_name),
                app_update_url = VALUES(app_update_url),
                app_update_message = VALUES(app_update_message)`,
            [
                signupPoints,
                Math.round(rate * 100) / 100,
                robozoneEnabled,
                String(req.body.robozone_badge || 'ROBOZONE').trim().slice(0, 40),
                String(req.body.robozone_title || '5 MODULE ROBOTICS JOURNEY').trim().slice(0, 200),
                String(req.body.robozone_subtitle || '').trim().slice(0, 300) || null,
                req.body.robozone_image_url ? String(req.body.robozone_image_url).trim().slice(0, 500) : null,
                String(req.body.robozone_cta_label || 'VIEW ROBOZONE').trim().slice(0, 80),
                robozoneCategoryId > 0 ? robozoneCategoryId : null,
                freePlayHomeEnabled,
                latestVersionCode,
                latestVersionName,
                updateUrl,
                updateMessage,
            ]
        );
        const settings = await loadMobileSettings();
        res.json({ success: true, message: 'Mobile settings updated', data: settings });
    } catch (error) {
        console.error('Update mobile settings error:', error);
        res.status(500).json({ success: false, message: 'Could not update mobile settings' });
    }
});

// Mobile ticket categories & pricing tiers -------------------------------------
router.get('/admin/tickets', requireAdmin, async (req, res) => {
    try {
        const categories = await fetchTicketCatalog(true);
        res.json({ success: true, data: categories });
    } catch (error) {
        console.error('Admin tickets error:', error);
        res.status(500).json({ success: false, message: 'Could not load tickets' });
    }
});

router.post('/admin/ticket-categories', requireAdmin, async (req, res) => {
    try {
        const name = String(req.body.name || '').trim().slice(0, 150);
        if (!name) {
            return res.status(400).json({ success: false, message: 'Category name is required' });
        }
        const slug = slugify(req.body.slug || name);
        const upsellEnabled = asBool(req.body.upsell_enabled);
        const upsellTypeId = asInt(req.body.upsell_ticket_type_id, 0);
        const upsellDiscount = Math.max(0, asMoney(req.body.upsell_discount));
        const upsellLabel = req.body.upsell_label ? String(req.body.upsell_label).trim().slice(0, 150) : null;
        if (upsellEnabled) {
            if (upsellTypeId <= 0) {
                return res.status(400).json({ success: false, message: 'Select an add-on ticket tier for the upsell' });
            }
            const upsellType = await db.query('SELECT id FROM dx_ticket_types WHERE id = ?', [upsellTypeId]);
            if (!upsellType.length) {
                return res.status(400).json({ success: false, message: 'Selected add-on ticket tier was not found' });
            }
        }
        await db.query(
            `INSERT INTO dx_ticket_categories
                (slug, name, tagline, description, image_url, cta_label, is_active, sort_order,
                 upsell_enabled, upsell_ticket_type_id, upsell_discount, upsell_label)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                slug,
                name,
                req.body.tagline ? String(req.body.tagline).trim().slice(0, 200) : null,
                req.body.description ? String(req.body.description).trim() : null,
                req.body.image_url ? String(req.body.image_url).trim().slice(0, 500) : null,
                req.body.cta_label ? String(req.body.cta_label).trim().slice(0, 80) : null,
                req.body.is_active === undefined ? 1 : asBool(req.body.is_active),
                asInt(req.body.sort_order, 0),
                upsellEnabled,
                upsellTypeId > 0 ? upsellTypeId : null,
                upsellDiscount,
                upsellLabel,
            ]
        );
        const categories = await fetchTicketCatalog(true);
        res.status(201).json({ success: true, message: 'Ticket category added', data: categories });
    } catch (error) {
        console.error('Add ticket category error:', error);
        const duplicate = error && (error.code === 'ER_DUP_ENTRY' || /Duplicate/i.test(String(error.message)));
        res.status(duplicate ? 409 : 500).json({
            success: false,
            message: duplicate ? 'A ticket category with this slug already exists' : 'Could not add ticket category',
        });
    }
});

router.put('/admin/ticket-categories/:id', requireAdmin, async (req, res) => {
    try {
        const id = asInt(req.params.id, 0);
        const existing = await db.query(
            `SELECT id, slug, is_active, upsell_enabled, upsell_ticket_type_id, upsell_discount, upsell_label
             FROM dx_ticket_categories WHERE id = ?`,
            [id]
        );
        if (!existing.length) {
            return res.status(404).json({ success: false, message: 'Ticket category not found' });
        }
        const current = existing[0];
        const name = String(req.body.name || '').trim().slice(0, 150);
        if (!name) {
            return res.status(400).json({ success: false, message: 'Category name is required' });
        }
        const slug = slugify(req.body.slug || name);
        const upsellEnabled = req.body.upsell_enabled === undefined
            ? asInt(current.upsell_enabled, 0)
            : asBool(req.body.upsell_enabled);
        const upsellTypeId = req.body.upsell_ticket_type_id === undefined
            ? asInt(current.upsell_ticket_type_id, 0)
            : asInt(req.body.upsell_ticket_type_id, 0);
        const upsellDiscount = req.body.upsell_discount === undefined
            ? Math.max(0, asMoney(current.upsell_discount))
            : Math.max(0, asMoney(req.body.upsell_discount));
        const upsellLabel = req.body.upsell_label === undefined
            ? (current.upsell_label || null)
            : (req.body.upsell_label ? String(req.body.upsell_label).trim().slice(0, 150) : null);
        if (upsellEnabled) {
            if (upsellTypeId <= 0) {
                return res.status(400).json({ success: false, message: 'Select an add-on ticket tier for the upsell' });
            }
            const upsellType = await db.query(
                'SELECT id, category_id FROM dx_ticket_types WHERE id = ?',
                [upsellTypeId]
            );
            if (!upsellType.length) {
                return res.status(400).json({ success: false, message: 'Selected add-on ticket tier was not found' });
            }
            if (asInt(upsellType[0].category_id, 0) === id) {
                return res.status(400).json({
                    success: false,
                    message: 'Upsell add-on must be a different ticket category from this category',
                });
            }
        }
        await db.query(
            `UPDATE dx_ticket_categories
             SET slug = ?, name = ?, tagline = ?, description = ?, image_url = ?,
                 cta_label = ?, is_active = ?, sort_order = ?,
                 upsell_enabled = ?, upsell_ticket_type_id = ?, upsell_discount = ?, upsell_label = ?
             WHERE id = ?`,
            [
                slug,
                name,
                req.body.tagline ? String(req.body.tagline).trim().slice(0, 200) : null,
                req.body.description ? String(req.body.description).trim() : null,
                req.body.image_url ? String(req.body.image_url).trim().slice(0, 500) : null,
                req.body.cta_label ? String(req.body.cta_label).trim().slice(0, 80) : null,
                req.body.is_active === undefined ? asInt(current.is_active, 1) : asBool(req.body.is_active),
                asInt(req.body.sort_order, 0),
                upsellEnabled,
                upsellTypeId > 0 ? upsellTypeId : null,
                upsellDiscount,
                upsellLabel,
                id,
            ]
        );
        const categories = await fetchTicketCatalog(true);
        res.json({ success: true, message: 'Ticket category updated', data: categories });
    } catch (error) {
        console.error('Update ticket category error:', error);
        const duplicate = error && (error.code === 'ER_DUP_ENTRY' || /Duplicate/i.test(String(error.message)));
        res.status(duplicate ? 409 : 500).json({
            success: false,
            message: duplicate ? 'A ticket category with this slug already exists' : 'Could not update ticket category',
        });
    }
});

router.delete('/admin/ticket-categories/:id', requireAdmin, async (req, res) => {
    try {
        const id = asInt(req.params.id, 0);
        await db.query(
            `UPDATE dx_ticket_categories
             SET upsell_enabled = 0, upsell_ticket_type_id = NULL, upsell_discount = 0, upsell_label = NULL
             WHERE upsell_ticket_type_id IN (SELECT id FROM dx_ticket_types WHERE category_id = ?)`,
            [id]
        );
        await db.query('DELETE FROM dx_ticket_categories WHERE id = ?', [id]);
        res.json({ success: true, message: 'Ticket category deleted' });
    } catch (error) {
        console.error('Delete ticket category error:', error);
        res.status(500).json({ success: false, message: 'Could not delete ticket category' });
    }
});

router.post('/admin/ticket-types', requireAdmin, async (req, res) => {
    try {
        const categoryId = asInt(req.body.category_id, 0);
        const label = String(req.body.label || '').trim().slice(0, 120);
        if (!categoryId || !label) {
            return res.status(400).json({ success: false, message: 'Category and ticket label are required' });
        }
        const category = await db.query('SELECT id FROM dx_ticket_categories WHERE id = ?', [categoryId]);
        if (!category.length) {
            return res.status(404).json({ success: false, message: 'Ticket category not found' });
        }
        const originalPrice = Math.max(0, asMoney(req.body.original_price));
        const offerPrice = Math.max(0, asMoney(req.body.offer_price));
        await db.query(
            `INSERT INTO dx_ticket_types
                (category_id, label, description, original_price, offer_price, loyalty_points,
                 persons_count, is_active, sort_order)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                categoryId,
                label,
                req.body.description ? String(req.body.description).trim().slice(0, 255) : null,
                originalPrice,
                offerPrice,
                Math.max(0, asInt(req.body.loyalty_points, 0)),
                Math.max(1, asInt(req.body.persons_count, 1)),
                req.body.is_active === undefined ? 1 : asBool(req.body.is_active),
                asInt(req.body.sort_order, 0),
            ]
        );
        const categories = await fetchTicketCatalog(true);
        res.status(201).json({ success: true, message: 'Ticket type added', data: categories });
    } catch (error) {
        console.error('Add ticket type error:', error);
        res.status(500).json({ success: false, message: 'Could not add ticket type' });
    }
});

router.put('/admin/ticket-types/:id', requireAdmin, async (req, res) => {
    try {
        const id = asInt(req.params.id, 0);
        const existing = await db.query('SELECT id FROM dx_ticket_types WHERE id = ?', [id]);
        if (!existing.length) {
            return res.status(404).json({ success: false, message: 'Ticket type not found' });
        }
        const categoryId = asInt(req.body.category_id, 0);
        const label = String(req.body.label || '').trim().slice(0, 120);
        if (!categoryId || !label) {
            return res.status(400).json({ success: false, message: 'Category and ticket label are required' });
        }
        await db.query(
            `UPDATE dx_ticket_types
             SET category_id = ?, label = ?, description = ?, original_price = ?, offer_price = ?,
                 loyalty_points = ?, persons_count = ?, is_active = ?, sort_order = ?
             WHERE id = ?`,
            [
                categoryId,
                label,
                req.body.description ? String(req.body.description).trim().slice(0, 255) : null,
                Math.max(0, asMoney(req.body.original_price)),
                Math.max(0, asMoney(req.body.offer_price)),
                Math.max(0, asInt(req.body.loyalty_points, 0)),
                Math.max(1, asInt(req.body.persons_count, 1)),
                req.body.is_active === undefined ? 1 : asBool(req.body.is_active),
                asInt(req.body.sort_order, 0),
                id,
            ]
        );
        await db.query(
            `UPDATE dx_ticket_categories
             SET upsell_enabled = 0, upsell_ticket_type_id = NULL, upsell_discount = 0, upsell_label = NULL
             WHERE upsell_ticket_type_id = ? AND id = ?`,
            [id, categoryId]
        );
        const categories = await fetchTicketCatalog(true);
        res.json({ success: true, message: 'Ticket type updated', data: categories });
    } catch (error) {
        console.error('Update ticket type error:', error);
        res.status(500).json({ success: false, message: 'Could not update ticket type' });
    }
});

router.delete('/admin/ticket-types/:id', requireAdmin, async (req, res) => {
    try {
        const id = asInt(req.params.id, 0);
        await db.query(
            `UPDATE dx_ticket_categories
             SET upsell_enabled = 0, upsell_ticket_type_id = NULL, upsell_discount = 0, upsell_label = NULL
             WHERE upsell_ticket_type_id = ?`,
            [id]
        );
        await db.query('DELETE FROM dx_ticket_types WHERE id = ?', [id]);
        res.json({ success: true, message: 'Ticket type deleted' });
    } catch (error) {
        console.error('Delete ticket type error:', error);
        res.status(500).json({ success: false, message: 'Could not delete ticket type' });
    }
});

// Mobile bookings (admin view) -------------------------------------------------
router.get('/admin/bookings', requireAdmin, async (req, res) => {
    try {
        const params = [];
        const clauses = [`payment_status = 'paid'`, `status = 'confirmed'`];
        const phone = normalizePhone(req.query.phone);
        if (phone) {
            clauses.push('user_phone = ?');
            params.push(phone);
        }
        const q = String(req.query.q || '').trim();
        if (q) {
            clauses.push('(booking_code LIKE ? OR user_phone LIKE ? OR user_name LIKE ? OR category_name LIKE ?)');
            params.push(`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`);
        }
        const where = clauses.length ? clauses.join(' AND ') : '1 = 1';
        const bookings = await loadBookingWithItems(where, params);
        res.json({ success: true, data: bookings });
    } catch (error) {
        console.error('Admin mobile bookings error:', error);
        res.status(500).json({ success: false, message: 'Could not load mobile bookings' });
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
        await ensureCouponOfferSchema();
        const rows = await db.query('SELECT * FROM dx_offers ORDER BY id DESC');
        res.json({ success: true, data: rows });
    } catch (error) {
        console.error('Admin offers error:', error);
        res.status(500).json({ success: false, message: 'Could not load offers' });
    }
});

router.post('/admin/offers', requireAdmin, async (req, res) => {
    try {
        const parsed = normalizeOfferPayload(req.body || {});
        if (parsed.error) {
            return res.status(400).json({ success: false, message: parsed.error });
        }
        const v = parsed.values;
        await ensureCouponOfferSchema();
        const header = await db.query(
            `INSERT INTO dx_offers
                (title, details, image_url, offer_kind, coupon_code, coupon_scope, discount_type,
                 discount_value, discount_amount, purchase_price, valid_from, valid_until, badge,
                 sort_order, is_active)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                v.title, v.details, v.image_url, v.offer_kind, v.coupon_code, v.coupon_scope,
                v.discount_type, v.discount_value, v.discount_amount, v.purchase_price,
                v.valid_from, v.valid_until, v.badge, v.sort_order, v.is_active,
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
        res.status(201).json({ success: true, data: serializeOffer(row), message: 'Offer created' });
    } catch (error) {
        console.error('Create offer error:', error);
        res.status(500).json({ success: false, message: 'Could not create offer' });
    }
});

router.put('/admin/offers/:id', requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        await ensureCouponOfferSchema();
        const existingRows = await db.query('SELECT * FROM dx_offers WHERE id = ?', [id]);
        if (!existingRows.length) {
            return res.status(404).json({ success: false, message: 'Offer not found' });
        }
        const bodyKeys = Object.keys(req.body || {});
        if (bodyKeys.length === 1 && bodyKeys[0] === 'is_active') {
            await db.query('UPDATE dx_offers SET is_active = ? WHERE id = ?', [asBool(req.body.is_active), id]);
            const [toggled] = await db.query('SELECT * FROM dx_offers WHERE id = ?', [id]);
            return res.json({ success: true, data: serializeOffer(toggled), message: 'Offer updated' });
        }
        const parsed = normalizeOfferPayload(req.body || {}, existingRows[0]);
        if (parsed.error) {
            return res.status(400).json({ success: false, message: parsed.error });
        }
        const v = parsed.values;
        await db.query(
            `UPDATE dx_offers
             SET title = ?, details = ?, image_url = ?, offer_kind = ?, coupon_code = ?,
                 coupon_scope = ?, discount_type = ?, discount_value = ?, discount_amount = ?,
                 purchase_price = ?, valid_from = ?, valid_until = ?, badge = ?, sort_order = ?,
                 is_active = ?
             WHERE id = ?`,
            [
                v.title, v.details, v.image_url, v.offer_kind, v.coupon_code, v.coupon_scope,
                v.discount_type, v.discount_value, v.discount_amount, v.purchase_price,
                v.valid_from, v.valid_until, v.badge, v.sort_order, v.is_active, id,
            ]
        );
        const [row] = await db.query('SELECT * FROM dx_offers WHERE id = ?', [id]);
        res.json({ success: true, data: serializeOffer(row), message: 'Offer updated' });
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
        await ensureProductMediaSchema();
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
        sql += ' ORDER BY p.is_highlighted DESC, p.id DESC';
        const rows = await db.query(sql, params);
        res.json({ success: true, data: rows.map(serializeProductRow) });
    } catch (error) {
        console.error('Admin products error:', error);
        res.status(500).json({ success: false, message: 'Could not load products' });
    }
});

const productPayload = (body, existing = null) => {
    const categoryId = asInt(body.category_id, 0);
    const gallery = body.image_urls !== undefined
        ? parseImageUrlList(body.image_urls)
        : parseImageUrlList(existing ? existing.image_urls : null);
    let primary;
    if (body.image_url !== undefined) {
        primary = String(body.image_url || '').trim().slice(0, 500) || null;
    } else if (existing && existing.image_url) {
        primary = String(existing.image_url).trim().slice(0, 500) || null;
    } else {
        primary = gallery[0] || null;
    }
    if (!primary && gallery.length > 0) {
        primary = gallery[0];
    }
    if (primary && !gallery.includes(primary)) {
        gallery.unshift(primary);
    }
    const imageUrls = gallery.length > 0 ? JSON.stringify(gallery.slice(0, 10)) : null;
    const highlighted = body.is_highlighted === undefined
        ? (existing ? asBool(existing.is_highlighted) : 0)
        : asBool(body.is_highlighted);
    return [
        categoryId > 0 ? categoryId : null,
        String(body.name || '').trim().slice(0, 200),
        body.description ? String(body.description) : null,
        primary,
        imageUrls,
        asMoney(body.mrp),
        asMoney(body.offer_price),
        body.stock_qty === '' || body.stock_qty === null || body.stock_qty === undefined ? null : asInt(body.stock_qty, 0),
        body.is_active === undefined ? 1 : asBool(body.is_active),
        highlighted,
    ];
};

router.post('/admin/products', requireAdmin, async (req, res) => {
    try {
        await ensureProductMediaSchema();
        if (!String(req.body.name || '').trim()) {
            return res.status(400).json({ success: false, message: 'Product name is required' });
        }
        const header = await db.query(
            `INSERT INTO dx_products
                (category_id, name, description, image_url, image_urls, mrp, offer_price, stock_qty, is_active, is_highlighted)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            productPayload(req.body)
        );
        const [rawRow] = await db.query(
            `SELECT p.*, c.name AS category_name FROM dx_products p
             LEFT JOIN dx_categories c ON c.id = p.category_id WHERE p.id = ?`,
            [header.insertId]
        );
        const row = serializeProductRow(rawRow);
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
        await ensureProductMediaSchema();
        const { id } = req.params;
        const existingRows = await db.query('SELECT * FROM dx_products WHERE id = ?', [id]);
        if (!existingRows.length) {
            return res.status(404).json({ success: false, message: 'Product not found' });
        }
        if (!String(req.body.name || '').trim()) {
            return res.status(400).json({ success: false, message: 'Product name is required' });
        }
        await db.query(
            `UPDATE dx_products
             SET category_id = ?, name = ?, description = ?, image_url = ?, image_urls = ?,
                 mrp = ?, offer_price = ?, stock_qty = ?, is_active = ?, is_highlighted = ?
             WHERE id = ?`,
            [...productPayload(req.body, existingRows[0]), id]
        );
        const [rawRow] = await db.query(
            `SELECT p.*, c.name AS category_name FROM dx_products p
             LEFT JOIN dx_categories c ON c.id = p.category_id WHERE p.id = ?`,
            [id]
        );
        res.json({ success: true, data: serializeProductRow(rawRow), message: 'Product updated' });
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
        const type = ['app', 'offer', 'product', 'free_play'].includes(req.body.type) ? req.body.type : 'app';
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

// ---------------------------------------------------------------------------
// Arcade games (synced from the mobile API POS tables) + free play offers
// ---------------------------------------------------------------------------

const serializeArcadeGame = (row) => ({
    id: asInt(row.id, 0),
    pos_game_id: asInt(row.pos_game_id, 0),
    name: row.name || '',
    category: String(row.category || 'ARCADE').toUpperCase() === 'VR' ? 'VR' : 'ARCADE',
    icon_url: row.icon_url || null,
    device_count: asInt(row.device_count, 0),
    sort_order: asInt(row.sort_order, 0),
    is_active: asBool(row.is_active),
    last_synced_at: row.last_synced_at || null,
    created_at: row.created_at || null,
    updated_at: row.updated_at || null,
});

const loadFreePlayGames = async (offerIds = null) => {
    let sql = `SELECT g.id, g.offer_id, g.game_id, g.game_name, ag.icon_url, ag.category
               FROM dx_free_game_offer_games g
               LEFT JOIN dx_arcade_games ag ON ag.id = g.game_id`;
    const params = [];
    if (Array.isArray(offerIds)) {
        if (!offerIds.length) return [];
        sql += ` WHERE g.offer_id IN (${offerIds.map(() => '?').join(',')})`;
        params.push(...offerIds);
    }
    sql += ' ORDER BY g.id ASC';
    const rows = await db.query(sql, params);
    return (rows || []).map((row) => ({
        id: asInt(row.id, 0),
        offer_id: asInt(row.offer_id, 0),
        game_id: asInt(row.game_id, 0),
        game_name: row.game_name || '',
        icon_url: row.icon_url || null,
        category: row.category || null,
    }));
};

const serializeFreePlayOffer = (row, games = []) => ({
    id: asInt(row.id, 0),
    offer_name: row.offer_name || null,
    title: row.title || row.offer_name || '',
    description: row.description || row.message || null,
    image_url: row.image_url || null,
    valid_from: row.valid_from || null,
    valid_until: row.valid_until || null,
    status: row.status || 'draft',
    published_at: row.published_at || null,
    republished_at: row.republished_at || null,
    notify_count: asInt(row.notify_count, 0),
    created_at: row.created_at || null,
    updated_at: row.updated_at || null,
    games,
});

const loadFreePlayOfferById = async (id) => {
    const rows = await db.query('SELECT * FROM dx_free_game_offers WHERE id = ?', [id]);
    if (!rows.length) return null;
    const games = await loadFreePlayGames([rows[0].id]);
    return serializeFreePlayOffer(rows[0], games);
};

const normalizeFreePlayPayload = (body, existing = null) => {
    const offer_name = String(body.offer_name ?? existing?.offer_name ?? '').trim().slice(0, 150);
    const title = String(body.title ?? existing?.title ?? '').trim().slice(0, 200);
    const description = String(
        body.description ?? existing?.description ?? existing?.message ?? ''
    ).trim().slice(0, 1000);
    const image_url = body.image_url !== undefined
        ? (String(body.image_url || '').trim().slice(0, 500) || null)
        : (existing?.image_url || null);
    const valid_from = body.valid_from !== undefined
        ? normalizeDateTimeInput(body.valid_from)
        : (existing?.valid_from || null);
    const valid_until = body.valid_until !== undefined
        ? normalizeDateTimeInput(body.valid_until)
        : (existing?.valid_until || null);

    if (!offer_name && !title) {
        return { error: 'Offer name or title is required' };
    }
    if (!valid_until) {
        return { error: 'Offer validity end date is required' };
    }
    if (valid_from && valid_until && valid_until <= valid_from) {
        return { error: 'Validity end must be after the start date' };
    }

    let gameIds = null;
    if (Array.isArray(body.games)) {
        gameIds = Array.from(new Set(body.games.map((value) => asInt(value, 0)).filter((value) => value > 0)));
    }

    return {
        values: {
            offer_name: offer_name || title,
            title: title || offer_name,
            description,
            image_url,
            valid_from,
            valid_until,
            gameIds,
        },
    };
};

const saveFreePlayOfferGames = async (offerId, gameIds) => {
    if (!Array.isArray(gameIds)) return;
    await db.query('DELETE FROM dx_free_game_offer_games WHERE offer_id = ?', [offerId]);
    for (const gameId of gameIds) {
        const rows = await db.query('SELECT id, name FROM dx_arcade_games WHERE id = ?', [gameId]);
        if (!rows.length) continue;
        await db.query(
            'INSERT INTO dx_free_game_offer_games (offer_id, game_id, game_name) VALUES (?, ?, ?)',
            [offerId, rows[0].id, rows[0].name]
        );
    }
};

const buildFreePlayStatus = async (offerRow, phone) => {
    if (!offerRow) {
        return { offer: null, redeemed_game_ids: [], remaining: 0 };
    }
    const games = await loadFreePlayGames([offerRow.id]);
    const offer = serializeFreePlayOffer(offerRow, games);
    const normalized = normalizePhone(phone);
    let redeemed = [];
    if (normalized) {
        redeemed = await db.query(
            'SELECT game_id FROM dx_free_game_redemptions WHERE offer_id = ? AND user_phone = ?',
            [offerRow.id, normalized]
        );
    }
    const validIds = new Set(offer.games.map((game) => game.game_id));
    const redeemedIds = Array.from(
        new Set((redeemed || []).map((row) => asInt(row.game_id, 0)).filter((id) => validIds.has(id)))
    );
    return {
        offer,
        redeemed_game_ids: redeemedIds,
        remaining: Math.max(0, offer.games.length - redeemedIds.length),
    };
};

const getActiveFreePlayOffer = async () => {
    const rows = await db.query(
        `SELECT * FROM dx_free_game_offers
         WHERE status = 'published'
           AND (valid_from IS NULL OR valid_from <= NOW())
           AND (valid_until IS NULL OR valid_until >= NOW())
         ORDER BY COALESCE(republished_at, published_at) DESC, id DESC
         LIMIT 1`
    );
    return rows[0] || null;
};

// Public: arcade games catalog with icons for the mobile Play section.
router.get('/games', async (req, res) => {
    try {
        const rows = await db.query(
            `SELECT id, pos_game_id, name, category, icon_url, device_count, sort_order,
                    is_active, last_synced_at, created_at, updated_at
             FROM dx_arcade_games
             WHERE is_active = 1
             ORDER BY sort_order ASC, name ASC`
        );
        res.json({ success: true, data: (rows || []).map(serializeArcadeGame) });
    } catch (error) {
        console.error('Public games error:', error);
        res.status(500).json({ success: false, message: 'Could not load games' });
    }
});

// Public: active free play offer + redemptions for the given phone.
router.get('/free-play/status', async (req, res) => {
    try {
        const offerRow = await getActiveFreePlayOffer();
        const status = await buildFreePlayStatus(offerRow, req.query.phone);
        res.json({ success: true, data: status });
    } catch (error) {
        console.error('Free play status error:', error);
        res.status(500).json({ success: false, message: 'Could not load free play offer' });
    }
});

// Public: redeem one eligible game under an active free play offer.
router.post('/free-play/redeem', async (req, res) => {
    try {
        const phone = normalizePhone(req.body?.phone);
        const offerId = asInt(req.body?.offer_id, 0);
        const gameId = asInt(req.body?.game_id, 0);
        if (!phone) {
            return res.status(400).json({ success: false, message: 'A valid phone number is required' });
        }
        if (!offerId || !gameId) {
            return res.status(400).json({ success: false, message: 'Offer and game are required' });
        }

        const offerRows = await db.query(
            `SELECT *, (valid_until IS NOT NULL AND valid_until < NOW()) AS is_expired,
                       (valid_from IS NOT NULL AND valid_from > NOW()) AS not_started
             FROM dx_free_game_offers WHERE id = ?`,
            [offerId]
        );
        if (!offerRows.length || offerRows[0].status !== 'published') {
            return res.status(404).json({ success: false, message: 'This free play offer is not active' });
        }
        if (Number(offerRows[0].is_expired) === 1) {
            return res.status(400).json({ success: false, message: 'This free play offer has expired' });
        }
        if (Number(offerRows[0].not_started) === 1) {
            return res.status(400).json({ success: false, message: 'This free play offer has not started yet' });
        }

        const offerGames = await db.query(
            'SELECT game_id, game_name FROM dx_free_game_offer_games WHERE offer_id = ? AND game_id = ?',
            [offerId, gameId]
        );
        if (!offerGames.length) {
            return res.status(400).json({ success: false, message: 'This game is not part of the offer' });
        }

        const existing = await db.query(
            'SELECT id FROM dx_free_game_redemptions WHERE offer_id = ? AND game_id = ? AND user_phone = ?',
            [offerId, gameId, phone]
        );
        if (!existing.length) {
            const userRows = await db.query('SELECT name FROM dx_mobile_users WHERE phone = ?', [phone]);
            const userName = String(req.body?.name || userRows[0]?.name || '').trim().slice(0, 150) || null;
            const cardId = req.body?.card_id !== undefined && req.body?.card_id !== null
                ? asInt(req.body.card_id, 0) || null
                : null;
            const deviceName = req.body?.device_name
                ? String(req.body.device_name).trim().slice(0, 150)
                : null;
            const deviceMac = req.body?.device_mac
                ? String(req.body.device_mac).trim().slice(0, 100)
                : null;
            await db.query(
                `INSERT INTO dx_free_game_redemptions
                    (offer_id, game_id, game_name, user_phone, user_name, card_id, device_name, device_mac)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
                [offerId, gameId, offerGames[0].game_name, phone, userName, cardId, deviceName, deviceMac]
            );
        }

        const status = await buildFreePlayStatus(offerRows[0], phone);
        res.json({
            success: true,
            data: status,
            message: existing.length ? 'Game already redeemed' : 'Free game activated',
        });
    } catch (error) {
        console.error('Free play redeem error:', error);
        res.status(500).json({ success: false, message: 'Could not activate this free game' });
    }
});

// Admin: list synced arcade games.
router.get('/admin/games', requireAdmin, async (req, res) => {
    try {
        const rows = await db.query(
            `SELECT id, pos_game_id, name, category, icon_url, device_count, sort_order,
                    is_active, last_synced_at, created_at, updated_at
             FROM dx_arcade_games
             ORDER BY sort_order ASC, name ASC`
        );
        res.json({ success: true, data: (rows || []).map(serializeArcadeGame) });
    } catch (error) {
        console.error('Admin games error:', error);
        res.status(500).json({ success: false, message: 'Could not load games' });
    }
});

// Admin: sync active games from the mobile API database (es_game/es_device/es_setup).
router.post('/admin/games/sync', requireAdmin, async (req, res) => {
    try {
        const mobileGames = await mobileDb.query(
            "SELECT id, game_name, status FROM es_game WHERE UPPER(status) = 'ACTIVE' ORDER BY game_name ASC"
        );
        if (!Array.isArray(mobileGames)) {
            return res.status(502).json({ success: false, message: 'Mobile API games could not be read' });
        }

        const counts = new Map();
        try {
            const deviceCounts = await mobileDb.query(
                `SELECT s.game_id, COUNT(DISTINCT d.id) AS device_count
                 FROM es_device d
                 INNER JOIN es_setup s ON s.id = d.setup_id
                 WHERE UPPER(d.status) = 'ACTIVE' AND UPPER(s.is_current) = 'YES' AND s.game_id IS NOT NULL
                 GROUP BY s.game_id`
            );
            for (const row of deviceCounts || []) {
                counts.set(asInt(row.game_id, 0), asInt(row.device_count, 0));
            }
        } catch (countError) {
            console.error('Device count sync warning:', countError.message);
        }

        let synced = 0;
        for (const game of mobileGames) {
            const name = String(game.game_name || '').trim();
            const posId = asInt(game.id, 0);
            if (!name || !posId) continue;
            const category = /^VR/i.test(name) ? 'VR' : 'ARCADE';
            await db.query(
                `INSERT INTO dx_arcade_games
                    (pos_game_id, name, category, device_count, is_active, last_synced_at)
                 VALUES (?, ?, ?, ?, 1, NOW())
                 ON DUPLICATE KEY UPDATE
                    name = VALUES(name),
                    category = VALUES(category),
                    device_count = VALUES(device_count),
                    last_synced_at = NOW()`,
                [posId, name.slice(0, 150), category, counts.get(posId) || 0]
            );
            synced += 1;
        }

        const rows = await db.query(
            `SELECT id, pos_game_id, name, category, icon_url, device_count, sort_order,
                    is_active, last_synced_at, created_at, updated_at
             FROM dx_arcade_games
             ORDER BY sort_order ASC, name ASC`
        );
        res.json({
            success: true,
            data: { synced, games: (rows || []).map(serializeArcadeGame) },
            message: `Synced ${synced} game${synced === 1 ? '' : 's'} from mobile API`,
        });
    } catch (error) {
        console.error('Game sync error:', error);
        res.status(500).json({ success: false, message: 'Could not sync games from mobile API' });
    }
});

// Admin: update game icon/category/order/visibility.
router.put('/admin/games/:id', requireAdmin, async (req, res) => {
    try {
        const id = asInt(req.params.id, 0);
        const existingRows = await db.query('SELECT * FROM dx_arcade_games WHERE id = ?', [id]);
        if (!existingRows.length) {
            return res.status(404).json({ success: false, message: 'Game not found' });
        }
        const existing = existingRows[0];
        const body = req.body || {};
        const iconUrl = body.icon_url !== undefined
            ? (String(body.icon_url || '').trim().slice(0, 500) || null)
            : (existing.icon_url || null);
        const category = body.category !== undefined
            ? (String(body.category).toUpperCase() === 'VR' ? 'VR' : 'ARCADE')
            : existing.category;
        const sortOrder = body.sort_order !== undefined
            ? asInt(body.sort_order, existing.sort_order)
            : asInt(existing.sort_order, 0);
        const isActive = body.is_active !== undefined
            ? asBool(body.is_active)
            : asBool(existing.is_active);

        await db.query(
            'UPDATE dx_arcade_games SET icon_url = ?, category = ?, sort_order = ?, is_active = ? WHERE id = ?',
            [iconUrl, category, sortOrder, isActive, id]
        );
        const updatedRows = await db.query('SELECT * FROM dx_arcade_games WHERE id = ?', [id]);
        res.json({ success: true, data: serializeArcadeGame(updatedRows[0]), message: 'Game updated' });
    } catch (error) {
        console.error('Update game error:', error);
        res.status(500).json({ success: false, message: 'Could not update game' });
    }
});

// Admin: free play offers CRUD + publish/republish.
router.get('/admin/free-play-offers', requireAdmin, async (req, res) => {
    try {
        const offers = await db.query('SELECT * FROM dx_free_game_offers ORDER BY id DESC');
        const games = await loadFreePlayGames(null);
        const grouped = new Map();
        for (const game of games) {
            if (!grouped.has(game.offer_id)) grouped.set(game.offer_id, []);
            grouped.get(game.offer_id).push(game);
        }
        res.json({
            success: true,
            data: (offers || []).map((row) => serializeFreePlayOffer(row, grouped.get(asInt(row.id, 0)) || [])),
        });
    } catch (error) {
        console.error('Admin free play list error:', error);
        res.status(500).json({ success: false, message: 'Could not load free play offers' });
    }
});

router.post('/admin/free-play-offers', requireAdmin, async (req, res) => {
    try {
        const parsed = normalizeFreePlayPayload(req.body || {});
        if (parsed.error) {
            return res.status(400).json({ success: false, message: parsed.error });
        }
        const v = parsed.values;
        const header = await db.query(
            `INSERT INTO dx_free_game_offers
                (offer_name, title, description, message, image_url, valid_from, valid_until, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, 'draft')`,
            [v.offer_name, v.title, v.description, v.description, v.image_url, v.valid_from, v.valid_until]
        );
        const offerId = header.insertId;
        await saveFreePlayOfferGames(offerId, v.gameIds);
        const offer = await loadFreePlayOfferById(offerId);
        res.status(201).json({ success: true, data: offer, message: 'Free play offer saved' });
    } catch (error) {
        console.error('Create free play offer error:', error);
        res.status(500).json({ success: false, message: 'Could not create free play offer' });
    }
});

router.put('/admin/free-play-offers/:id', requireAdmin, async (req, res) => {
    try {
        const id = asInt(req.params.id, 0);
        const existingRows = await db.query('SELECT * FROM dx_free_game_offers WHERE id = ?', [id]);
        if (!existingRows.length) {
            return res.status(404).json({ success: false, message: 'Free play offer not found' });
        }
        const parsed = normalizeFreePlayPayload(req.body || {}, existingRows[0]);
        if (parsed.error) {
            return res.status(400).json({ success: false, message: parsed.error });
        }
        const v = parsed.values;
        await db.query(
            `UPDATE dx_free_game_offers
             SET offer_name = ?, title = ?, description = ?, message = ?, image_url = ?,
                 valid_from = ?, valid_until = ?
             WHERE id = ?`,
            [v.offer_name, v.title, v.description, v.description, v.image_url, v.valid_from, v.valid_until, id]
        );
        await saveFreePlayOfferGames(id, v.gameIds);
        const offer = await loadFreePlayOfferById(id);
        res.json({ success: true, data: offer, message: 'Free play offer updated' });
    } catch (error) {
        console.error('Update free play offer error:', error);
        res.status(500).json({ success: false, message: 'Could not update free play offer' });
    }
});

router.delete('/admin/free-play-offers/:id', requireAdmin, async (req, res) => {
    try {
        const id = asInt(req.params.id, 0);
        await db.query('DELETE FROM dx_free_game_offer_games WHERE offer_id = ?', [id]);
        await db.query('DELETE FROM dx_free_game_offers WHERE id = ?', [id]);
        res.json({ success: true, message: 'Free play offer deleted' });
    } catch (error) {
        console.error('Delete free play offer error:', error);
        res.status(500).json({ success: false, message: 'Could not delete free play offer' });
    }
});

// Publish (or republish) a free play offer and notify every app user.
router.post('/admin/free-play-offers/:id/publish', requireAdmin, async (req, res) => {
    try {
        const id = asInt(req.params.id, 0);
        const rows = await db.query('SELECT * FROM dx_free_game_offers WHERE id = ?', [id]);
        if (!rows.length) {
            return res.status(404).json({ success: false, message: 'Free play offer not found' });
        }
        const offer = rows[0];
        const games = await loadFreePlayGames([id]);
        if (!games.length) {
            return res.status(400).json({ success: false, message: 'Select at least one game before publishing' });
        }
        const untilMs = offer.valid_until
            ? new Date(String(offer.valid_until).replace(' ', 'T')).getTime()
            : NaN;
        if (!Number.isFinite(untilMs) || untilMs <= Date.now()) {
            return res.status(400).json({ success: false, message: 'Set a future validity date before publishing' });
        }

        const isRepublish = offer.status === 'published' || !!offer.published_at;
        await db.query(
            `UPDATE dx_free_game_offers
             SET republished_at = CASE WHEN published_at IS NULL THEN republished_at ELSE NOW() END,
                 status = 'published',
                 published_at = COALESCE(published_at, NOW()),
                 notify_count = notify_count + 1
             WHERE id = ?`,
            [id]
        );

        const gameNames = games.map((game) => game.game_name).filter(Boolean);
        const namesText = gameNames.length > 3
            ? `${gameNames.slice(0, 3).join(', ')} +${gameNames.length - 3} more`
            : gameNames.join(', ');
        const push = await pushToAllUsers({
            title: String(offer.title || offer.offer_name || 'Free Play Offer').slice(0, 90),
            body: `Congrats! You have got an offer to play ${namesText} FREE at DimensionX Gaming Arcade. Go to the store and avail before it expires.`,
            type: 'free_play',
            id,
        });

        const updated = await loadFreePlayOfferById(id);
        let message = isRepublish ? 'Free play offer republished' : 'Free play offer published';
        if (push.configured) {
            message += ` and notification sent to ${push.sent} device${push.sent === 1 ? '' : 's'}`;
        } else {
            message += ' (push notifications are not configured)';
        }
        res.json({ success: true, data: { offer: updated, push }, message });
    } catch (error) {
        console.error('Publish free play offer error:', error);
        res.status(500).json({ success: false, message: 'Could not publish free play offer' });
    }
});

module.exports = router;
