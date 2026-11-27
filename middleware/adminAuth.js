const jwt = require('jsonwebtoken');
const { supabaseAdmin } = require('../lib/supabase');

const JWT_SECRET = process.env.JWT_SECRET || 'vevaha-admin-secret-key-32-chars-long';

/**
 * Admin Authentication Middleware
 * Validates JWT token and ensures requester has 'admin' privileges
 */
async function requireAdmin(req, res, next) {
    try {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            return res.status(401).json({ success: false, error: 'Unauthorized: Admin authentication token required' });
        }

        const token = authHeader.split(' ')[1];
        if (!token) {
            return res.status(401).json({ success: false, error: 'Unauthorized: Empty token provided' });
        }

        let decoded;
        try {
            decoded = jwt.verify(token, JWT_SECRET);
        } catch (jwtErr) {
            // Also attempt to check if it's a Supabase token
            try {
                const { data: { user }, error } = await supabaseAdmin.auth.getUser(token);
                if (!error && user) {
                    // Check if this user is marked as admin or matches admin email
                    const adminEmail = (process.env.ADMIN_EMAIL || 'admin@vevahamatrimony.com').toLowerCase();
                    const supportEmail = 'support@vevahamatrimony.com';
                    const userEmail = (user.email || '').toLowerCase();

                    if (userEmail === adminEmail || userEmail === supportEmail) {
                        req.adminUser = { id: user.id, email: user.email, role: 'admin' };
                        return next();
                    }

                    // Check profile is_admin flag if table column exists
                    try {
                        const { data: profile } = await supabaseAdmin
                            .from('profiles')
                            .select('is_admin')
                            .eq('id', user.id)
                            .maybeSingle();

                        if (profile && profile.is_admin === true) {
                            req.adminUser = { id: user.id, email: user.email, role: 'admin' };
                            return next();
                        }
                    } catch (_) {}
                }
            } catch (_) {}

            return res.status(401).json({ success: false, error: 'Unauthorized: Invalid or expired admin session' });
        }

        if (!decoded || decoded.role !== 'admin') {
            return res.status(403).json({ success: false, error: 'Forbidden: Administrator privileges required' });
        }

        req.adminUser = decoded;
        next();
    } catch (err) {
        console.error('[adminAuth] Error:', err.message);
        res.status(500).json({ success: false, error: 'Admin authorization error' });
    }
}

/**
 * Generate an Admin JWT token
 */
function generateAdminToken(adminData, expiresIn = '24h') {
    return jwt.sign(
        {
            id: adminData.id || 'admin-root',
            email: adminData.email,
            name: adminData.name || 'System Administrator',
            role: 'admin'
        },
        JWT_SECRET,
        { expiresIn }
    );
}

module.exports = {
    requireAdmin,
    generateAdminToken,
    JWT_SECRET
};
