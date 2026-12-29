const fs = require('fs');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');
const { supabaseAdmin } = require('./supabase');
const { detectSchemaColumns, applySiteFilter, getStoragePath } = require('./site-isolation');

const SITES = {
    vevaha: {
        key: 'vevaha',
        name: 'Vevaha Matrimony',
        shortName: 'Vevaha',
        domain: process.env.FRONTEND_URL || 'https://www.vevahamatrimony.com',
        memberIdPrefix: 'VM',
        color: '#db2777',
        badgeClass: 'b-pink',
        description: 'All-community flagship matrimony platform',
        projectDir: path.join(__dirname, '..'),
        storagePrefix: ''
    },
    vishvakarma: {
        key: 'vishvakarma',
        name: 'Vishwakarma Matrimony',
        shortName: 'Vishwakarma',
        domain: process.env.VISHVAKARMA_URL || 'https://vishwakarmavevaha.com',
        memberIdPrefix: 'VK',
        color: '#7c3aed',
        badgeClass: 'b-violet',
        description: 'Exclusive matrimony platform for the Vishwakarma community',
        projectDir: path.resolve(__dirname, '..', '..', 'vishvakarma-matrimony'),
        storagePrefix: 'vishvakarma/'
    },
    remarriage: {
        key: 'remarriage',
        name: 'Vevaha Marumanam',
        shortName: 'Vevaha Marumanam',
        domain: process.env.REMARRIAGE_URL || 'https://vevahamarumanam.com',
        memberIdPrefix: 'RM',
        color: '#059669',
        badgeClass: 'b-green',
        description: 'Open to all castes, exclusively for Divorced, Widowed & Widower remarriages',
        projectDir: path.resolve(__dirname, '..', '..', 'remarriage-matrimony'),
        storagePrefix: 'remarriage/'
    }
};

const SITE_KEYS = Object.keys(SITES);
const ROOT_DATA_DIR = path.join(__dirname, '..', 'data');
const SITES_DATA_DIR = path.join(ROOT_DATA_DIR, 'sites');
if (!fs.existsSync(SITES_DATA_DIR)) fs.mkdirSync(SITES_DATA_DIR, { recursive: true });

// Optional per-site Supabase client cache (uses separate DB if site-specific env vars are provided)
const siteClients = {};
function getSupabaseForSite(siteKey) {
    if (!siteKey || siteKey === 'all' || siteKey === 'vevaha') return supabaseAdmin;
    if (siteClients[siteKey]) return siteClients[siteKey];

    const upper = siteKey.toUpperCase();
    const url = process.env[`${upper}_SUPABASE_URL`];
    const key = process.env[`${upper}_SUPABASE_SERVICE_ROLE_KEY`];
    if (url && key) {
        siteClients[siteKey] = createClient(url, key, {
            auth: { autoRefreshToken: false, persistSession: false }
        });
        return siteClients[siteKey];
    }
    return supabaseAdmin;
}

function normalizeSiteKey(raw) {
    const s = String(raw || '').trim().toLowerCase();
    if (s === 'all') return 'all';
    if (SITES[s]) return s;
    return 'all';
}

function getSiteMeta(siteKey) {
    return SITES[siteKey] || SITES.vevaha;
}

function getSiteDataDir(siteKey) {
    if (!siteKey || siteKey === 'vevaha' || siteKey === 'all') return ROOT_DATA_DIR;
    const dir = path.join(SITES_DATA_DIR, siteKey);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function getLinkedProjectDataDir(siteKey) {
    const meta = SITES[siteKey];
    if (!meta || !meta.projectDir) return null;
    const candidates = [
        meta.projectDir,
        siteKey === 'vishvakarma' ? path.resolve(__dirname, '..', '..', 'vishwakarma_matrimony') : null,
        siteKey === 'remarriage' ? path.resolve(__dirname, '..', '..', 'remarriage_matrimony') : null
    ].filter(Boolean);
    for (const dir of candidates) {
        if (fs.existsSync(dir)) return path.join(dir, 'data');
    }
    return null;
}

function loadSiteJson(siteKey, fileName, fallback) {
    // 1. Prefer linked standalone project's data/ file if it exists locally (keeps standalone & unified admin 100% synced)
    if (siteKey !== 'vevaha' && siteKey !== 'all') {
        const linkedDir = getLinkedProjectDataDir(siteKey);
        if (linkedDir) {
            const lp = path.join(linkedDir, fileName);
            if (fs.existsSync(lp)) {
                try { return JSON.parse(fs.readFileSync(lp, 'utf8').replace(/^\uFEFF/, '')); } catch (_) {}
            }
        }
    }
    const dir = getSiteDataDir(siteKey);
    const fp = path.join(dir, fileName);
    if (fs.existsSync(fp)) {
        try { return JSON.parse(fs.readFileSync(fp, 'utf8').replace(/^\uFEFF/, '')); } catch (_) {}
    }
    return fallback;
}

function saveSiteJson(siteKey, fileName, data) {
    const payload = JSON.stringify(data, null, 2);
    const dir = getSiteDataDir(siteKey);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, fileName), payload, 'utf8');

    // Sync to standalone project folder's data/ if co-located
    if (siteKey !== 'vevaha' && siteKey !== 'all') {
        const linkedDir = getLinkedProjectDataDir(siteKey);
        if (linkedDir) {
            if (!fs.existsSync(linkedDir)) fs.mkdirSync(linkedDir, { recursive: true });
            fs.writeFileSync(path.join(linkedDir, fileName), payload, 'utf8');
        }
    }
    return true;
}

function defaultSiteSettings(siteKey) {
    const m = getSiteMeta(siteKey);
    return {
        siteKey: m.key,
        siteName: m.name,
        domain: m.domain,
        memberIdPrefix: m.memberIdPrefix,
        supportEmail: 'vevahamatrimonydb@gmail.com',
        supportPhone: '+91 9487161672',
        maintenanceMode: false,
        requireDocumentVerification: process.env.REQUIRE_DOCUMENT_VERIFICATION === 'true',
        requireEsign: process.env.REQUIRE_ESIGN === 'true',
        communityRestriction: siteKey === 'vishvakarma',
        restrictedCaste: siteKey === 'vishvakarma' ? 'Vishwakarma' : '',
        remarriageOnly: siteKey === 'remarriage',
        blockOngoingDivorceArrangements: siteKey === 'remarriage',
        updatedAt: new Date().toISOString()
    };
}

function getSiteSettings(siteKey) {
    const key = SITES[siteKey] ? siteKey : 'vevaha';
    const def = defaultSiteSettings(key);
    const saved = loadSiteJson(key, 'site_settings.json', null);
    return saved ? { ...def, ...saved } : def;
}

function saveSiteSettings(siteKey, updates, adminUser) {
    const key = SITES[siteKey] ? siteKey : 'vevaha';
    const cur = getSiteSettings(key);
    const next = {
        ...cur,
        ...updates,
        siteKey: key,
        updatedAt: new Date().toISOString(),
        updatedBy: adminUser?.name || adminUser?.email || 'Owner'
    };
    saveSiteJson(key, 'site_settings.json', next);
    return next;
}

function detectProfileSiteKey(profile) {
    if (!profile) return 'vevaha';
    if (profile.site_key && SITES[profile.site_key]) return profile.site_key;
    const mid = String(profile.member_id || '').toUpperCase();
    if (mid.startsWith('VK')) return 'vishvakarma';
    if (mid.startsWith('RM')) return 'remarriage';
    return 'vevaha';
}

function applyAdminSiteScope(query, schema, siteKey, table = 'profiles', allowedSites = SITE_KEYS, sharingCtx = null) {
    if (siteKey && siteKey !== 'all') {
        return applySiteFilter(query, schema.hasSiteKey, siteKey, table, sharingCtx);
    }
    // When siteKey === 'all', still respect allowedSites if restricted
    if (allowedSites && allowedSites.length > 0 && allowedSites.length < SITE_KEYS.length) {
        if (schema.hasSiteKey) {
            const parts = allowedSites.map(k => k === 'vevaha' ? 'site_key.eq.vevaha,site_key.is.null' : `site_key.eq.${k}`);
            return query.or(parts.join(','));
        }
    }
    return query;
}

async function getSignedDocumentUrl(client, bucket, filePath) {
    if (!filePath) return null;
    if (/^https?:\/\//i.test(filePath)) return filePath;
    try {
        if (bucket === 'profile-pictures') {
            const { data } = client.storage.from(bucket).getPublicUrl(filePath);
            return data?.publicUrl || null;
        }
        const { data, error } = await client.storage.from(bucket).createSignedUrl(filePath, 3600);
        if (!error && data?.signedUrl) return data.signedUrl;
    } catch (_) {}
    return null;
}

const AUDIT_FILE = path.join(ROOT_DATA_DIR, 'admin_audit.json');
function recordAudit({ admin, site = 'vevaha', action, member_id = null, detail = '' }) {
    try {
        let logs = [];
        if (fs.existsSync(AUDIT_FILE)) {
            logs = JSON.parse(fs.readFileSync(AUDIT_FILE, 'utf8'));
            if (!Array.isArray(logs)) logs = [];
        }
        logs.unshift({
            id: `aud_${Date.now()}_${Math.random().toString(36).slice(-4)}`,
            at: new Date().toISOString(),
            admin: admin?.name || admin?.email || 'Admin',
            role: admin?.role || 'owner',
            site,
            action,
            member_id,
            detail
        });
        if (logs.length > 500) logs = logs.slice(0, 500);
        fs.writeFileSync(AUDIT_FILE, JSON.stringify(logs, null, 2), 'utf8');
    } catch (_) {}
}

function getAuditLogs(siteKey = 'all', limit = 50) {
    try {
        if (!fs.existsSync(AUDIT_FILE)) return [];
        let logs = JSON.parse(fs.readFileSync(AUDIT_FILE, 'utf8'));
        if (!Array.isArray(logs)) return [];
        if (siteKey && siteKey !== 'all') {
            logs = logs.filter(l => l.site === siteKey);
        }
        return logs.slice(0, limit);
    } catch (_) {
        return [];
    }
}

module.exports = {
    SITES,
    SITE_KEYS,
    getSupabaseForSite,
    normalizeSiteKey,
    getSiteMeta,
    getSiteDataDir,
    loadSiteJson,
    saveSiteJson,
    getSiteSettings,
    saveSiteSettings,
    detectProfileSiteKey,
    applyAdminSiteScope,
    getSignedDocumentUrl,
    recordAudit,
    getAuditLogs,
    detectSchemaColumns,
    getStoragePath
};
