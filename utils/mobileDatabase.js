// Bridge to the mobile API database (dxmobileapi) used to read POS games,
// devices and setups during the staff-portal "Sync Games" action.
class MobileDatabase {
    constructor() {
        this.baseUrl = (process.env.MOBILE_OCI_API_URL || process.env.OCI_API_URL || 'https://db.unifylead.com').replace(/\/$/, '');
        this.apiKey = process.env.MOBILE_OCI_API_KEY || process.env.OCI_API_KEY;
        this.dbName = process.env.MOBILE_DB_NAME || 'scanex';
    }

    async query(sql, params = []) {
        const response = await fetch(`${this.baseUrl}/api/sql`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-api-key': this.apiKey,
                'x-db-name': this.dbName,
            },
            body: JSON.stringify({ sql, params }),
        });

        let payload = {};
        try {
            payload = await response.json();
        } catch {
            payload = {};
        }

        if (!response.ok) {
            throw new Error(payload.error || `Mobile database request failed with ${response.status}`);
        }

        return payload.data;
    }
}

module.exports = new MobileDatabase();
