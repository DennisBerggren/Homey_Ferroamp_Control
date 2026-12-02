/**
 * Ferroamp API Client for Homey - Token Persistent Version
 */

const fetch = require('node-fetch');
const crypto = require('crypto');

class FerroampAPI {
    constructor(systemId, email, password) {
        this.systemId = systemId;
        this.email = email;
        this.password = password;
        
        this.authBaseUrl = 'https://auth.eu.prod.ferroamp.com/realms/public/protocol/openid-connect';
        this.portalBaseUrl = 'https://portal.ferroamp.com';
        // EMS-config flyttade i dec 2026 från portal.ferroamp.com till API-domänen
        // (portalen svarar nu med sin webbsida på /service/...)
        this.apiBaseUrl = 'https://api.eu.prod.ferroamp.com';
        this.clientId = 'portal-frontend-ng-production';
        
        this.accessToken = null;
        this.refreshToken = null;
        this.tokenExpiry = null;
        this.cookies = {};
        
        // Callback för när tokens förnyas
        this.on_token_refreshed = null;

        // Kö för config-anrop: läs-ändra-skriv körs ett i taget så att kort som körs
        // samtidigt inte skriver över varandras ändringar
        this._configQueue = Promise.resolve();
        // Senast skickade config. Används som bas en kort stund efter en skrivning,
        // ifall portalens "current" inte hunnit uppdateras när nästa kort läser
        this._lastWritten = null;
        this._lastWrittenAt = 0;
        this.writeCacheMs = 30 * 1000;
    }

    generatePKCE() {
        const verifier = crypto.randomBytes(32).toString('base64url');
        const challenge = crypto.createHash('sha256')
            .update(verifier)
            .digest('base64url');
        return { verifier, challenge };
    }

    async login() {
        try {
            console.log('--- Starting Ferroamp login process (Persistent Version) ---');
            this.cookies = {}; // Rensa sessionen
            
            const pkce = this.generatePKCE();
            const state = crypto.randomBytes(16).toString('hex');
            const nonce = crypto.randomBytes(16).toString('hex');
            
            const authUrl = `${this.authBaseUrl}/auth?` + new URLSearchParams({
                client_id: this.clientId,
                redirect_uri: `${this.portalBaseUrl}/en/callback`,
                response_type: 'code',
                scope: 'openid',
                state: state,
                nonce: nonce,
                code_challenge: pkce.challenge,
                code_challenge_method: 'S256'
            });

            const commonHeaders = {
                'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8'
            };

            // 1. Hämta inloggningssidan
            const authResponse = await fetch(authUrl, {
                method: 'GET',
                headers: commonHeaders,
                redirect: 'manual'
            });
            
            this.extractCookies(authResponse);
            const authHtml = await authResponse.text();
            
            const actionMatch = authHtml.match(/action="([^"]+)"/);
            if (!actionMatch) throw new Error('Could not find login form action');
            const rawAction = actionMatch[1].replace(/&amp;/g, '&');
            const actionUrl = new URL(rawAction, authResponse.url).toString();

            // 2. Parse and include all form inputs (hidden fields like execution, client_id etc.)
            const formData = new URLSearchParams();
            const inputRe = /<input[^>]*name="([^"]+)"(?:[^>]*value="([^"]*)")?/g;
            let m;
            while ((m = inputRe.exec(authHtml)) !== null) {
                const name = m[1];
                const value = typeof m[2] === 'undefined' ? '' : m[2];
                formData.append(name, value);
            }
            // Override with credentials
            formData.set('username', this.email);
            formData.set('password', this.password);

            const loginResponse = await fetch(actionUrl, {
                method: 'POST',
                headers: {
                    ...commonHeaders,
                    'Content-Type': 'application/x-www-form-urlencoded',
                    'Cookie': this.getCookieHeader(),
                    'Referer': authUrl,
                    'Origin': new URL(this.authBaseUrl).origin
                },
                body: formData.toString(),
                redirect: 'manual'
            });

            this.extractCookies(loginResponse);
            const redirectUrl = loginResponse.headers.get('location');
            console.log('Step 3 Status:', loginResponse.status);

            if (![302, 303].includes(loginResponse.status) || !redirectUrl) {
                throw new Error(`Login failed (Status: ${loginResponse.status}). Wait a while before retry.`);
            }

            // 3. Fånga koden
            const codeMatch = redirectUrl.match(/[?&#]code=([^&]+)/);
            let authCode = codeMatch ? codeMatch[1] : null;

            if (!authCode) {
                const codeResponse = await fetch(redirectUrl, {
                    method: 'GET',
                    headers: { ...commonHeaders, 'Cookie': this.getCookieHeader() },
                    redirect: 'manual'
                });
                const finalLoc = codeResponse.headers.get('location') || redirectUrl;
                const finalMatch = finalLoc.match(/[?&#]code=([^&]+)/);
                if (finalMatch) authCode = finalMatch[1];
            }

            if (!authCode) throw new Error('Could not find authorization code');

            // 4. Byt kod mot tokens
            const tokenData = new URLSearchParams({
                grant_type: 'authorization_code',
                client_id: this.clientId,
                redirect_uri: `${this.portalBaseUrl}/en/callback`,
                code: authCode,
                code_verifier: pkce.verifier
            });

            const tokenResponse = await fetch(`${this.authBaseUrl}/token`, {
                method: 'POST',
                headers: { ...commonHeaders, 'Content-Type': 'application/x-www-form-urlencoded' },
                body: tokenData.toString()
            });

            const tokens = await tokenResponse.json();
            this.accessToken = tokens.access_token;
            this.refreshToken = tokens.refresh_token;
            this.tokenExpiry = Date.now() + (tokens.expires_in * 1000);

            console.log('--- ✅ Login Successful! ---');
            return true;

        } catch (error) {
            console.error('Login error:', error.message);
            throw error;
        }
    }

    async ensureValidToken() {
        if (!this.accessToken || Date.now() >= this.tokenExpiry - 30000) {
            if (this.refreshToken) await this.refreshAccessToken();
            else await this.login();
        }
    }

    async refreshAccessToken() {
        try {
            console.log('🔄 Refreshing access token...');
            const tokenData = new URLSearchParams({
                grant_type: 'refresh_token',
                client_id: this.clientId,
                refresh_token: this.refreshToken
            });
            const response = await fetch(`${this.authBaseUrl}/token`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                body: tokenData.toString()
            });
            if (response.ok) {
                const tokens = await response.json();
                this.accessToken = tokens.access_token;
                this.refreshToken = tokens.refresh_token;
                this.tokenExpiry = Date.now() + (tokens.expires_in * 1000);
                
                // Notify app that tokens were refreshed
                if (this.on_token_refreshed) {
                    this.on_token_refreshed(this.accessToken, this.refreshToken, this.tokenExpiry);
                }
                
                console.log('✅ Token refreshed successfully!');
            } else {
                console.log('⚠️ Token refresh failed, logging in again...');
                await this.login();
            }
        } catch (e) { 
            console.log('⚠️ Token refresh error, logging in again...');
            await this.login(); 
        }
    }

    async startPowerStream(facilityId, onData, onError) {
        await this.ensureValidToken();

        const body = JSON.stringify({
            operationName: 'OnPowerData',
            query: 'subscription OnPowerData($facilityId: FacilityID!) { newPowerData(facilityId: $facilityId) { batteryPower gridPower loadPower pvPower ehubPower timestamp } }',
            variables: { facilityId: String(facilityId) }
        });

        const response = await fetch('https://api.eu.prod.ferroamp.com/graphql/stream', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Accept': 'text/event-stream',
                'Authorization': `Bearer ${this.accessToken}`
            },
            body
        });

        if (!response.ok) {
            throw new Error(`SSE stream HTTP ${response.status}`);
        }

        // node-fetch returnerar en Node.js ReadableStream — lyssna med 'data'-event
        const stream = response.body;
        let buffer = '';

        stream.on('data', (chunk) => {
            buffer += chunk.toString();
            const lines = buffer.split('\n');
            buffer = lines.pop(); // spara ofullständig rad

            for (const line of lines) {
                if (line.startsWith('data:')) {
                    try {
                        const json = JSON.parse(line.slice(5).trim());
                        const d = json?.data?.newPowerData;
                        if (d) onData(d);
                    } catch (e) {
                        // Ignorera parse-fel
                    }
                }
            }
        });

        stream.on('end', () => {
            onError && onError(new Error('SSE stream ended'));
        });

        stream.on('error', (err) => {
            onError && onError(err);
        });

        // Returnera en funktion för att stänga strömmen
        return () => stream.destroy();
    }

    async getStatus() {
        await this.ensureValidToken();
        // Portal dashboard endpoint — returnerar last_ui, esos (SOC), ssos (PV-strängar)
        const url = `https://api.eu.prod.ferroamp.com/settings/topology/get?facility_id=${this.systemId}`;
        const response = await fetch(url, {
            headers: { 'Authorization': `Bearer ${this.accessToken}` },
            timeout: 30000
        });
        if (!response.ok) throw new Error(`getStatus HTTP ${response.status}`);
        const data = await response.json();

        const ui = data.last_ui || {};

        // SOC: medelvärde av alla ESO-enheter
        const esoEntries = Object.values(data.esos || {});
        const socValues = esoEntries.map(e => e.last?.soc).filter(v => v != null);
        const soc = socValues.length > 0
            ? Math.round(socValues.reduce((a, b) => a + b, 0) / socValues.length)
            : null;

        // Solproduktion: summa av PV-strängar
        const ssoEntries = Object.values(data.ssos || {});
        const solar = Math.round(ssoEntries.length > 0
            ? ssoEntries.reduce((sum, s) => sum + (s.last?.p ?? 0), 0)
            : (ui.pvPower?.val ?? 0));

        // Förbrukning: summa av pLoadQ1+Q2+Q3 om last_ui är färsk, annars okänd
        // pLoadQ = aktiv lasteffekt per fas (Q = quadrature/active i Ferroamps nomenklatur)
        // Saknas värdena helt är förbrukningen okänd (null), inte 0 W
        const loadPhases = [ui.pLoadQ1?.val, ui.pLoadQ2?.val, ui.pLoadQ3?.val];
        const consumption = loadPhases.some(v => v != null)
            ? Math.round(loadPhases.reduce((sum, v) => sum + (v ?? 0), 0))
            : null;

        // Batteri: beräknas från ESO-enheternas ström × spänning
        // Negativt i = laddar batteri (ström flödar in), positivt = laddar ur
        // Vi vänder: positivt = laddar, negativt = laddar ur
        const batteryRaw = esoEntries.reduce((sum, e) => {
            const i = e.last?.i ?? 0;
            const u = e.last?.u ?? 0;
            return sum + (i * u);
        }, 0);
        const battery = Math.round(-batteryRaw);

        // Grid: energibalans — Solar - Consumption - (-battery) = Grid export
        // battery är nu positivt vid laddning (tar från solceller)
        // Grid (negativt = export, positivt = import)
        const grid = consumption != null ? Math.round(consumption + battery - solar) : null;

        return { soc, solar, grid, battery, consumption };
    }

    async getConfig() {
        await this.ensureValidToken();
        const url = `${this.apiBaseUrl}/service/ems-config/v1/current/${this.systemId}`;
        const response = await fetch(url, {
            headers: { 'Authorization': `Bearer ${this.accessToken}` }
        });
        const text = await response.text();
        if (!response.ok) {
            throw new Error(`getConfig HTTP ${response.status}${this.describeResponse(response, url)}`);
        }
        try {
            return JSON.parse(text);
        } catch (e) {
            // Portalen svarar ibland med en HTML-sida i stället för JSON (t.ex. omdirigering
            // till inloggning eller underhållssida). Logga vart vi hamnade så att det går att felsöka.
            throw new Error(`Ferroamp portal returned a web page instead of settings (HTTP ${response.status}${this.describeResponse(response, url)})`);
        }
    }

    // Status, innehållstyp och slutadress efter eventuella omdirigeringar (utan token eller query)
    describeResponse(response, requestedUrl) {
        const type = response.headers && response.headers.get ? response.headers.get('content-type') : null;
        let finalUrl = response.url || requestedUrl;
        try {
            const u = new URL(finalUrl);
            finalUrl = `${u.origin}${u.pathname}`;
        } catch (e) { /* behåll som den är */ }
        const parts = [];
        if (type) parts.push(`type ${type.split(';')[0]}`);
        if (finalUrl && finalUrl !== requestedUrl) parts.push(`redirected to ${finalUrl}`);
        return parts.length ? `, ${parts.join(', ')}` : '';
    }

    async setConfig(payload) {
        await this.ensureValidToken();
        const url = `${this.apiBaseUrl}/service/ems-config/v1/commands/set/${this.systemId}`;
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${this.accessToken}`
            },
            body: JSON.stringify({ payload })
        });
        const text = await response.text();
        // Tidigare ignorerades misslyckade anrop tyst — kasta fel så att flow-kortet visar det
        if (!response.ok) {
            throw new Error(`setConfig HTTP ${response.status}: ${text.slice(0, 200)}`);
        }
        return response.status === 201 || text === 'Created';
    }

    _enqueue(task) {
        const run = this._configQueue.then(task, task);
        // Ett fel i ett anrop ska inte blockera kön för nästa
        this._configQueue = run.catch(() => {});
        return run;
    }

    /**
     * Läs aktuell config (emsConfig.data). Väntar in pågående skrivningar.
     */
    async readConfig() {
        return this._enqueue(async () => {
            const config = await this.getConfig();
            return config.emsConfig.data;
        });
    }

    /**
     * Läs-ändra-skriv i ett svep. mutator(payload) ändrar payload på plats.
     */
    async updateConfig(mutator) {
        return this._enqueue(async () => {
            let payload;
            if (this._lastWritten && Date.now() - this._lastWrittenAt < this.writeCacheMs) {
                payload = JSON.parse(JSON.stringify(this._lastWritten));
            } else {
                const config = await this.getConfig();
                payload = config.emsConfig.data;
            }
            await mutator(payload);
            const result = await this.setConfig(payload);
            this._lastWritten = JSON.parse(JSON.stringify(payload));
            this._lastWrittenAt = Date.now();
            return result;
        });
    }

    async setBatteryPower(discharge, charge) {
        return this.updateConfig((payload) => {
            payload.mode = 1; // Default mode för manuell styrning
            payload.battery.powerRef.discharge = discharge;
            payload.battery.powerRef.charge = charge;
        });
    }

    extractCookies(response) {
        // Prefer raw() when available (node-fetch provides an array of set-cookie headers)
        try {
            const raw = (response.headers && typeof response.headers.raw === 'function') ? response.headers.raw() : null;
            const setCookies = raw && raw['set-cookie'] ? raw['set-cookie'] : (response.headers.get && response.headers.get('set-cookie') ? [response.headers.get('set-cookie')] : []);
            setCookies.forEach(cookieStr => {
                const firstPart = cookieStr.split(';')[0];
                const idx = firstPart.indexOf('=');
                if (idx > 0) {
                    const name = firstPart.substring(0, idx).trim();
                    const value = firstPart.substring(idx + 1).trim();
                    this.cookies[name] = value;
                }
            });
        } catch (e) {
            // Fallback to previous naive parsing
            const setCookie = response.headers.get && response.headers.get('set-cookie');
            if (setCookie) {
                const cookies = setCookie.split(/,(?=[^;]*=)/);
                cookies.forEach(cookie => {
                    const parts = cookie.split(';')[0].split('=');
                    if (parts.length === 2) this.cookies[parts[0].trim()] = parts[1].trim();
                });
            }
        }
    }

    getCookieHeader() {
        return Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; ');
    }
}

module.exports = FerroampAPI;
