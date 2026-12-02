const crypto = require('crypto');

// Firebase Cloud Messaging (HTTP v1) sender.
// Configure either:
//   FCM_SERVICE_ACCOUNT  -> full service-account JSON as a single env value
// or the three fields:
//   FCM_PROJECT_ID, FCM_CLIENT_EMAIL, FCM_PRIVATE_KEY
const FCM_SCOPE = 'https://www.googleapis.com/auth/firebase.messaging';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const SEND_URL = 'https://fcm.googleapis.com/v1/projects';

let cachedAuth = { token: null, expiresAt: 0 };

const loadServiceAccount = () => {
    const raw = process.env.FCM_SERVICE_ACCOUNT;
    if (raw) {
        try {
            return JSON.parse(raw);
        } catch (error) {
            console.error('FCM_SERVICE_ACCOUNT is not valid JSON:', error.message);
            return null;
        }
    }
    const projectId = process.env.FCM_PROJECT_ID;
    const clientEmail = process.env.FCM_CLIENT_EMAIL;
    const privateKey = process.env.FCM_PRIVATE_KEY;
    if (!projectId || !clientEmail || !privateKey) {
        return null;
    }
    return { project_id: projectId, client_email: clientEmail, private_key: privateKey };
};

const base64url = (value) =>
    Buffer.from(value)
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');

const getAccessToken = async (account) => {
    const now = Math.floor(Date.now() / 1000);
    if (cachedAuth.token && cachedAuth.expiresAt > now + 60) {
        return cachedAuth.token;
    }

    const header = base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claims = base64url(
        JSON.stringify({
            iss: account.client_email,
            scope: FCM_SCOPE,
            aud: TOKEN_URL,
            iat: now,
            exp: now + 3600,
        })
    );
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(`${header}.${claims}`);
    const signature = signer
        .sign(String(account.private_key).replace(/\\n/g, '\n'))
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
    const assertion = `${header}.${claims}.${signature}`;

    const response = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `grant_type=${encodeURIComponent(
            'urn:ietf:params:oauth:grant-type:jwt-bearer'
        )}&assertion=${encodeURIComponent(assertion)}`,
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || !payload.access_token) {
        throw new Error(payload.error_description || 'Could not get the FCM access token');
    }
    cachedAuth = {
        token: payload.access_token,
        expiresAt: now + (Number(payload.expires_in) || 3600),
    };
    return cachedAuth.token;
};

const sendToOne = async (account, accessToken, token, payload) => {
    const response = await fetch(`${SEND_URL}/${account.project_id}/messages:send`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify({
            message: {
                token,
                notification: { title: payload.title, body: payload.body },
                data: payload.data || {},
                android: { priority: 'high' },
            },
        }),
    });

    if (response.ok) {
        return { token, ok: true };
    }

    const error = await response.json().catch(() => ({}));
    const status = error?.error?.status || String(response.status);
    const detail = JSON.stringify(error?.error || {});
    const invalid =
        response.status === 404 ||
        /UNREGISTERED|INVALID_ARGUMENT|registration token/i.test(detail);
    return { token, ok: false, invalid, status };
};

// Sends one notification to every token (10 in flight at a time).
// Returns the tokens FCM reported as dead so the caller can prune them.
const sendBroadcast = async (tokens, payload) => {
    const account = loadServiceAccount();
    if (!account || !account.project_id) {
        console.warn('FCM is not configured; skipping push notification');
        return { configured: false, sent: 0, failed: 0, invalidTokens: [] };
    }

    const accessToken = await getAccessToken(account);
    const queue = tokens.filter(Boolean);
    const invalidTokens = [];
    let sent = 0;
    let failed = 0;

    const worker = async () => {
        while (queue.length) {
            const token = queue.shift();
            try {
                const result = await sendToOne(account, accessToken, token, payload);
                if (result.ok) {
                    sent += 1;
                } else {
                    failed += 1;
                    if (result.invalid) {
                        invalidTokens.push(token);
                    }
                    console.error(
                        `FCM send failed (${result.status}) for token …${String(token).slice(-8)}`
                    );
                }
            } catch (error) {
                failed += 1;
                console.error('FCM send error:', error.message);
            }
        }
    };

    await Promise.all(
        Array.from({ length: Math.min(10, queue.length) }, () => worker())
    );

    return { configured: true, sent, failed, invalidTokens };
};

module.exports = { sendBroadcast };
