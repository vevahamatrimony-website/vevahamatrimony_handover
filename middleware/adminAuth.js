const jwt = require('jsonwebtoken');
const { supabaseAdmin } = require('../lib/supabase');

const JWT_SECRET = process.env.JWT_SECRET || 'vevaha-admin-secret-key-32-chars-long';
const ALL_SITE_KEYS = ['vevaha', 'vishvakarma', 'remarriage'];

function normalizeAllowedSites(raw, role) {
    if (role === 'owner') return [...ALL_SITE_KEYS];
    if (Array.isArray(raw) && raw.length) {
        const filtered = raw.map(s => String(s).trim().toLowerCase()).filter(s => ALL_SITE_KEYS.includes(s));
        if (filtered.length) return filtered;
    }
    return [...ALL_SITE_KEYS];
}

/**
 * Parse standard HTTP Cookie header into key-value map
 */
function parseCookies(req) {
    const list = {};
    const cookieHeader = req.headers.cookie;
    if (!cookieHeader) return list;
    cookieHeader.split(';').forEach(cookie => {
        const parts = cookie.split('=');
        const name = parts[0]?.trim();
        if (!name) return;
        const val = parts.slice(1).join('=').trim();
        try {
            list[name] = decodeURIComponent(val);
        } catch (_) {
            list[name] = val;
        }
    });
    return list;
}

/**
 * Extract admin token from request (Cookie 'vm_admin' or Authorization Bearer)
 */
function getAdminToken(req) {
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer ')) {
        return req.headers.authorization.split(' ')[1];
    }
    const cookies = parseCookies(req);
    if (cookies.vm_admin) {
        return cookies.vm_admin;
    }
    return null;
}

/**
 * Admin Authentication Middleware
 * Validates JWT token and attaches role ('owner' | 'site_admin' | 'staff') & allowedSites
 */
async function requireAdmin(req, res, next) {
    try {
        const token = getAdminToken(req);
        if (!token) {
            return res.status(401).json({ success: false, error: 'Unauthorized: Admin authentication required' });
        }

        let decoded;
        try {
            decoded = jwt.verify(token, JWT_SECRET);
        } catch (jwtErr) {
            try {
                const { data: { user }, error } = await supabaseAdmin.auth.getUser(token);
                if (!error && user) {
                    const adminEmail = (process.env.ADMIN_EMAIL || 'admin@vevahamatrimony.com').toLowerCase();
                    const userEmail = (user.email || '').toLowerCase();
                    const isStaff = user.user_metadata?.staff_account === true;
                    const metaRole = user.user_metadata?.admin_role;

                    if (userEmail === adminEmail || isStaff) {
                        const role = metaRole === 'site_admin' ? 'site_admin' : (isStaff ? 'staff' : 'owner');
                        req.adminUser = {
                            id: user.id,
                            email: user.email,
                            name: user.user_metadata?.name || (isStaff ? 'Staff Worker' : 'Administrator'),
                            role,
                            allowedSites: normalizeAllowedSites(user.user_metadata?.allowed_sites, role)
                        };
                        return next();
                    }
                }
            } catch (_) {}

            return res.status(401).json({ success: false, error: 'Session expired' });
        }

        if (!decoded || !['owner', 'site_admin', 'staff', 'admin'].includes(decoded.role)) {
            return res.status(403).json({ success: false, error: 'Forbidden: Admin access required' });
        }

        const role = decoded.role === 'staff' ? 'staff' : (decoded.role === 'site_admin' ? 'site_admin' : 'owner');
        req.adminUser = {
            id: decoded.id || 'admin-root',
            email: decoded.email || 'vevaha@vevahamatrimony.com',
            username: decoded.username || (role === 'owner' ? 'vevaha' : 'worker'),
            name: decoded.name || (role === 'owner' ? 'Owner' : 'Staff Worker'),
            role,
            allowedSites: normalizeAllowedSites(decoded.allowedSites, role)
        };
        next();
    } catch (err) {
        console.error('[adminAuth] Error:', err.message);
        res.status(500).json({ success: false, error: 'Admin authorization error' });
    }
}

/**
 * Require Owner Role (super admin across all websites: packages, series, staff management, revenue reports, global settings)
 */
function requireOwner(req, res, next) {
    requireAdmin(req, res, () => {
        if (req.adminUser && req.adminUser.role === 'owner') {
            return next();
        }
        return res.status(403).json({ success: false, error: 'Access restricted to Owner account' });
    });
}

/**
 * Require Owner or Site Admin (for website-level management such as packages, series, revenue reports)
 */
function requireSiteOwner(req, res, next) {
    requireAdmin(req, res, () => {
        if (req.adminUser && ['owner', 'site_admin'].includes(req.adminUser.role)) {
            return next();
        }
        return res.status(403).json({ success: false, error: 'Access restricted to Owner or Site Admin account' });
    });
}

/**
 * Check if authenticated admin is permitted to access the requested siteKey
 */
function canAccessSite(adminUser, siteKey) {
    if (!adminUser) return false;
    if (adminUser.role === 'owner') return true;
    const allowed = adminUser.allowedSites || ALL_SITE_KEYS;
    if (siteKey === 'all') return allowed.length > 0;
    return allowed.includes(siteKey);
}

/**
 * Generate an Admin JWT token
 */
function generateAdminToken(adminData, expiresIn = '30d') {
    const role = adminData.role || 'owner';
    return jwt.sign(
        {
            id: adminData.id || 'admin-root',
            email: adminData.email,
            username: adminData.username || '',
            name: adminData.name || (role === 'owner' ? 'Owner' : 'Staff Worker'),
            role,
            allowedSites: normalizeAllowedSites(adminData.allowedSites, role)
        },
        JWT_SECRET,
        { expiresIn }
    );
}

module.exports = {
    requireAdmin,
    requireOwner,
    requireSiteOwner,
    canAccessSite,
    generateAdminToken,
    parseCookies,
    getAdminToken,
    JWT_SECRET,
    ALL_SITE_KEYS
};
