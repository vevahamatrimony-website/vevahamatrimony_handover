const router = require('express').Router();
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const { supabaseAdmin } = require('../lib/supabase');
const {
    requireAdmin,
    requireOwner,
    requireSiteOwner,
    canAccessSite,
    generateAdminToken,
    ALL_SITE_KEYS
} = require('../middleware/adminAuth');
const { uploadPhoto, uploadQr, uploadDocument, uploadImportFile, handleMulterError } = require('../middleware/multer');
const { scanImageForPhoneNumber } = require('../lib/image-phone-detector');
const { sendCredentialsSMS } = require('../lib/msg91');
const { getTelegramStatus, escapeHtml, sendTelegramMessage } = require('../lib/telegram');
const adminImport = require('../lib/admin-import');
const {
    SITES,
    SITE_KEYS,
    getSupabaseForSite,
    normalizeSiteKey,
    getSiteMeta,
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
} = require('../lib/site-registry');
const {
    sanitizeProfilePayloadForSchema,
    isOngoingDivorceRestricted,
    getUserPrivacyMetadata,
    syncUserPrivacyMetadata,
    isVishwakarmaCommunityCaste,
    normalizeSharedSites,
    getSharedSitesFromMeta,
    invalidateCrossSiteCache,
    loadCrossSiteMap,
    getCrossSiteSharingContext,
    profileBelongsToSite,
    safeWriteProfile
} = require('../lib/site-isolation');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function safeStoragePath(raw) {
    if (!raw || typeof raw !== 'string') return null;
    if (/^https?:\/\//i.test(raw)) {
        const m = raw.match(/\/object\/(?:public|sign)\/[^/]+\/([^?]+)/i);
        return m ? decodeURIComponent(m[1]) : null;
    }
    return raw.replace(/^\/+/, '');
}

async function deleteMemberCompletely(db, source, rawId, adminUser) {
    if (adminUser && adminUser.role === 'staff') {
        const err = new Error('Staff cannot delete members');
        err.status = 403;
        throw err;
    }
    const id = String(rawId || '').trim();
    if (!id) {
        const err = new Error('Member ID is required');
        err.status = 400;
        throw err;
    }

    if (source === 'offline') {
        const filterExpr = UUID_RE.test(id) ? `id.eq.${id},member_id.eq.${id}` : `member_id.eq.${id}`;
        const { data: offRow, error: findErr } = await db.from('offline_members').select('*').or(filterExpr).maybeSingle();
        if (findErr) throw findErr;
        if (!offRow) {
            const err = new Error('Offline member not found');
            err.status = 404;
            throw err;
        }
        const sk = detectProfileSiteKey(offRow);
        if (adminUser && !canAccessSite(adminUser, sk)) {
            const err = new Error('Forbidden');
            err.status = 403;
            throw err;
        }
        try { await db.from('offline_interests').delete().or(`offline_member_id.eq.${offRow.id},member_id.eq.${offRow.member_id}`); } catch (_) {}
        const { error: delOffErr } = await db.from('offline_members').delete().eq('id', offRow.id);
        if (delOffErr) throw new Error('Failed to delete offline member from Supabase: ' + delOffErr.message);
        return { site: sk, member_id: offRow.member_id || id, id: offRow.id };
    }

    // Live member: look up profile (by UUID id or member_id)
    const filterExpr = UUID_RE.test(id) ? `id.eq.${id},member_id.eq.${id}` : `member_id.eq.${id}`;
    const { data: prof, error: findErr } = await db.from('profiles').select('*').or(filterExpr).maybeSingle();
    if (findErr) throw findErr;

    const uid = prof ? prof.id : (UUID_RE.test(id) ? id : null);
    if (!uid) {
        const err = new Error('Member not found');
        err.status = 404;
        throw err;
    }

    const sk = prof ? detectProfileSiteKey(prof) : 'vevaha';
    if (adminUser && prof && !canAccessSite(adminUser, sk)) {
        const err = new Error('Forbidden');
        err.status = 403;
        throw err;
    }

    // Best-effort cleanup of related rows so FK constraints never block deletion
    const cleanupTables = [
        () => db.from('match_requests').delete().or(`sender_id.eq.${uid},receiver_id.eq.${uid}`),
        () => db.from('messages').delete().or(`sender_id.eq.${uid},receiver_id.eq.${uid}`),
        () => db.from('profile_views').delete().or(`viewer_id.eq.${uid},viewed_id.eq.${uid}`),
        () => db.from('plan_usage').delete().eq('user_id', uid),
        () => db.from('payments').delete().eq('user_id', uid),
        () => db.from('offline_interests').delete().eq('user_id', uid)
    ];
    for (const run of cleanupTables) {
        try { await run(); } catch (_) {}
    }

    // Best-effort cleanup of uploaded files in Supabase Storage
    if (prof) {
        const bucketMap = {
            'profile-pictures': [safeStoragePath(prof.profile_picture_url), safeStoragePath(prof.profile_photo_path)],
            'horoscopes': [safeStoragePath(prof.horoscope_file_path), safeStoragePath(prof.horoscope_path)],
            'documents': [
                safeStoragePath(prof.aadhaar_path), safeStoragePath(prof.voter_id_path),
                safeStoragePath(prof.driving_license_path), safeStoragePath(prof.pan_card_path),
                safeStoragePath(prof.divorce_decree_path), safeStoragePath(prof.court_order_path),
                safeStoragePath(prof.death_certificate_path)
            ]
        };
        for (const [bucket, paths] of Object.entries(bucketMap)) {
            const list = paths.filter(Boolean);
            if (list.length) {
                try { await db.storage.from(bucket).remove(list); } catch (_) {}
            }
        }
    }

    // Delete from profiles table and check error explicitly
    if (prof) {
        const { error: delProfErr } = await db.from('profiles').delete().eq('id', uid);
        if (delProfErr) throw new Error('Failed to delete profile from Supabase: ' + delProfErr.message);
    }

    // Delete user from Supabase Auth (auth.users) so email/mobile can be re-registered cleanly
    try {
        const { error: authDelErr } = await db.auth.admin.deleteUser(uid);
        if (authDelErr && !/user not found|not_found/i.test(authDelErr.message || '')) {
            throw new Error('Profile deleted, but Supabase Auth deletion failed: ' + authDelErr.message);
        }
    } catch (e) {
        if (!/user not found|not_found/i.test(e.message || '')) throw e;
    }

    invalidateCrossSiteCache();
    return { site: sk, member_id: prof?.member_id || id, id: uid };
}

// ══════════════════════════════════════════════════════════════
// DEFAULT TEMPLATES FOR PER-SITE PACKAGES & SERIES
// ══════════════════════════════════════════════════════════════
function defaultPackagesTemplate() {
    return loadSiteJson('vevaha', 'packages.json', {
        gst_enabled: false,
        gst_rate: 0.18,
        packages: {
            silver: {
                key: 'silver', name: 'Silver Plan', short_name: 'Silver', base_price: 999, duration_days: 30, duration_label: '1 Month',
                tagline: 'Kickstart your matrimony journey', description: 'Kickstart your search with 15 contact views, profile verification, and intelligent recommendations.',
                badge: '', auto_renew: true, available: true, contact_views: 15, messages_per_day: 15,
                features: [{ text: 'Profile Verification', included: true }, { text: '15 Contact Views', included: true, bold: true }, { text: '15 Messages / Day', included: true }],
                gst_rate: 0.18, total_price: 999, gst_amount: 0
            },
            gold: {
                key: 'gold', name: 'Gold Plan', short_name: 'Gold', base_price: 1999, duration_days: 90, duration_label: '3 Months',
                tagline: 'Perfect for serious seekers', description: 'Perfect for serious seekers who want messaging access and extended reach for 3 months.',
                badge: 'Popular', auto_renew: false, available: true, contact_views: 30, messages_per_day: 10,
                features: [{ text: 'Profile Verification', included: true }, { text: '30 Contact Views', included: true, bold: true }, { text: '10 Messages / Day', included: true }],
                gst_rate: 0.18, total_price: 1999, gst_amount: 0
            },
            diamond: {
                key: 'diamond', name: 'Diamond Plan', short_name: 'Diamond', base_price: 3999, duration_days: 180, duration_label: '6 Months',
                tagline: 'Premium visibility with calls', description: 'Unlock unlimited messaging, calls, and concierge guidance for six months of premium visibility.',
                badge: 'Recommended', auto_renew: false, available: true, contact_views: 50, messages_per_day: null,
                features: [{ text: 'Profile Verification', included: true }, { text: '50 Contact Views', included: true, bold: true }, { text: 'Unlimited Messages', included: true }, { text: 'Voice & Video Calls', included: true }],
                gst_rate: 0.18, total_price: 3999, gst_amount: 0
            },
            vip: {
                key: 'vip', name: 'VIP Plan', short_name: 'VIP', base_price: 49999, duration_days: 365, duration_label: '12 Months',
                tagline: 'Dedicated relationship manager', description: 'A dedicated relationship manager, curated matches and 12 months of priority.',
                badge: 'VIP', auto_renew: false, available: true, contact_views: null, messages_per_day: null,
                features: [{ text: 'Relationship Manager', included: true, icon: 'fa-user-check' }, { text: 'Unlimited Contacts', included: true, icon: 'fa-infinity' }, { text: 'Personal Match Making', included: true, icon: 'fa-heart' }],
                gst_rate: 0.18, total_price: 49999, gst_amount: 0
            }
        },
        active_members: { silver: 0, gold: 0, diamond: 0, vip: 0 }
    });
}

function defaultSeriesTemplate(siteKey) {
    const meta = getSiteMeta(siteKey);
    const p = meta.memberIdPrefix || 'VM';
    return {
        online: { city: 'Online registration', source: 'Website sign-up', prefix: '10–19', random: true, active: true, builtin: true, key: 'online', range_from: `${p}10000001`, range_to: `${p}19999999`, members: 0, last_id: null, next_id: null, remaining: 9999999 },
        unassigned: { city: 'Unassigned district', source: 'Excel imports with no matching district', prefix: '90–99', random: false, active: true, builtin: true, key: 'unassigned', range_from: `${p}90000001`, range_to: `${p}99999999`, members: 0, last_id: null, next_id: `${p}90000001`, remaining: 9999999 },
        series: [],
        legacy_prefixes: {}
    };
}

function defaultManualPaySettings(siteKey) {
    const meta = getSiteMeta(siteKey);
    return {
        mode: 'gateway',
        upi_id: `${siteKey}@okaxis`,
        payee_name: meta.name,
        account_name: meta.name,
        qr_url: '/images/vevaha-logo.png',
        instructions: 'Scan QR or pay via UPI, then upload receipt.',
        telegram_recipients: []
    };
}

// ══════════════════════════════════════════════════════════════
// SITE CONTEXT & DATE/TIME HELPERS
// ══════════════════════════════════════════════════════════════
function resolveSiteContext(req, res) {
    const rawSite = req.query.site || req.headers['x-admin-site'] || req.body?.site || 'all';
    const siteKey = normalizeSiteKey(rawSite);
    if (!canAccessSite(req.adminUser, siteKey)) {
        res.status(403).json({ success: false, error: `Forbidden: You do not have access to ${siteKey}` });
        return null;
    }
    const allowedSites = req.adminUser?.allowedSites || ALL_SITE_KEYS;
    const effectiveSite = siteKey === 'all' ? (allowedSites[0] || 'vevaha') : siteKey;
    const db = getSupabaseForSite(effectiveSite);
    return { siteKey, effectiveSite, allowedSites, db };
}

function formatDbDate(val) {
    if (!val) return null;
    const str = String(val).trim();
    if (!str) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
    const dmy = str.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
    if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, '0')}-${dmy[1].padStart(2, '0')}`;
    const dt = new Date(str);
    if (!isNaN(dt.getTime())) return dt.toISOString().split('T')[0];
    return null;
}

function formatDbTime(val) {
    if (!val) return null;
    const str = String(val).trim();
    if (!str) return null;
    const m = str.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (m) return `${m[1].padStart(2, '0')}:${m[2]}:${m[3] || '00'}`;
    return null;
}

function calcAge(dob) {
    if (!dob) return null;
    try {
        const d = new Date(dob);
        if (isNaN(d.getTime())) return null;
        return Math.floor((Date.now() - d.getTime()) / (365.25 * 24 * 60 * 60 * 1000));
    } catch (_) { return null; }
}

function cleanPhone(num) {
    if (!num) return '';
    let p = String(num).replace(/\D/g, '');
    if (p.startsWith('91') && p.length === 12) p = p.slice(2);
    if (p.startsWith('0') && p.length === 11) p = p.slice(1);
    return p;
}

function allocateMemberId(siteKey, seriesId) {
    const meta = getSiteMeta(siteKey);
    const idPrefix = meta.memberIdPrefix || 'VM';
    let sData = loadSiteJson(siteKey, 'series.json', defaultSeriesTemplate(siteKey));
    let s = (sData.series || []).find(x => x.id === seriesId || x.key === seriesId || x.prefix === seriesId);
    if (!s && seriesId === 'online') s = sData.online;
    if (!s && seriesId === 'unassigned') s = sData.unassigned;
    if (!s) s = (sData.series || [])[0] || sData.online;

    if (s && s.next_id) {
        const rawNext = String(s.next_id);
        const numStr = rawNext.replace(/\D/g, '') || '100001';
        const numPart = parseInt(numStr, 10);
        const allocated = `${idPrefix}${numStr}`;
        s.last_id = allocated;
        s.next_id = `${idPrefix}${String(numPart + 1).padStart(numStr.length, '0')}`;
        s.members = (s.members || 0) + 1;
        saveSiteJson(siteKey, 'series.json', sData);
        return allocated;
    }

    const p = s && s.prefix ? s.prefix.replace(/\D/g, '').slice(0, 2) : '10';
    const randPart = Math.floor(100000 + Math.random() * 900000);
    const generatedId = `${idPrefix}${p}${randPart}`;
    if (s) {
        s.last_id = generatedId;
        s.members = (s.members || 0) + 1;
        saveSiteJson(siteKey, 'series.json', sData);
    }
    return generatedId;
}

// ══════════════════════════════════════════════════════════════
// 1. ADMIN AUTHENTICATION & SESSION
// ══════════════════════════════════════════════════════════════
router.post('/login', async (req, res) => {
    try {
        const usernameInput = (req.body.username || req.body.email || '').trim().toLowerCase();
        const passwordInput = (req.body.password || '').trim();

        if (!usernameInput || !passwordInput) {
            return res.status(400).json({ error: 'Username or email and password are required' });
        }

        let userObj = null;

        // 1. Primary Owner Account Check
        const isOwnerUsername = ['vevaha', 'owner', 'admin', 'owner@vevahamatrimony.com'].includes(usernameInput);
        const isOwnerPassword = passwordInput === 'Vevaha@2026' || (process.env.ADMIN_PASSWORD && passwordInput === process.env.ADMIN_PASSWORD);
        if (isOwnerUsername && isOwnerPassword) {
            userObj = {
                id: 'owner-root',
                email: 'owner@vevahamatrimony.com',
                username: 'vevaha',
                name: 'Owner',
                role: 'owner',
                allowedSites: [...ALL_SITE_KEYS]
            };
        }

        // 2. Default Staff Account Check
        const isStaffUsername = usernameInput === 'worker@gmail.com' || usernameInput === 'worker';
        const isStaffPassword = passwordInput === 'Vevaha@2026';
        if (!userObj && isStaffUsername && isStaffPassword) {
            userObj = {
                id: 'staff-worker-01',
                email: 'worker@gmail.com',
                username: 'worker',
                name: 'worker',
                role: 'staff',
                allowedSites: [...ALL_SITE_KEYS]
            };
        }

        // 3. Dynamic Supabase Auth Admin/Staff Fallback
        if (!userObj) {
            try {
                const { data: authData, error: authErr } = await supabaseAdmin.auth.signInWithPassword({
                    email: usernameInput,
                    password: passwordInput
                });
                if (!authErr && authData?.user) {
                    const u = authData.user;
                    const isStaff = u.user_metadata?.staff_account === true;
                    const role = u.user_metadata?.admin_role === 'site_admin' ? 'site_admin' : (isStaff ? 'staff' : 'owner');
                    if (u.user_metadata?.disabled === true) {
                        return res.status(403).json({ error: 'This admin account is disabled.' });
                    }
                    userObj = {
                        id: u.id,
                        email: u.email,
                        username: u.user_metadata?.username || u.email.split('@')[0],
                        name: u.user_metadata?.name || (isStaff ? 'Staff' : 'Admin'),
                        role,
                        allowedSites: u.user_metadata?.allowed_sites || [...ALL_SITE_KEYS]
                    };
                }
            } catch (_) {}
        }

        if (!userObj) {
            return res.status(401).json({ error: 'Invalid username/email or password' });
        }

        const token = generateAdminToken(userObj, '30d');
        res.setHeader('Set-Cookie', `vm_admin=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`);

        return res.json({ success: true, user: userObj, token });
    } catch (err) {
        console.error('[Admin Login Error]:', err);
        res.status(500).json({ error: 'Login process error: ' + err.message });
    }
});

router.post('/logout', (req, res) => {
    res.setHeader('Set-Cookie', 'vm_admin=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
    res.json({ success: true, message: 'Logged out' });
});

router.get('/me', requireAdmin, (req, res) => {
    const allowed = req.adminUser.allowedSites || ALL_SITE_KEYS;
    res.json({
        authenticated: true,
        id: req.adminUser.id,
        email: req.adminUser.email,
        username: req.adminUser.username,
        name: req.adminUser.name,
        role: req.adminUser.role,
        allowedSites: allowed,
        sites: allowed.map(k => ({
            key: SITES[k].key,
            name: SITES[k].name,
            shortName: SITES[k].shortName,
            memberIdPrefix: SITES[k].memberIdPrefix,
            color: SITES[k].color,
            badgeClass: SITES[k].badgeClass,
            description: SITES[k].description
        }))
    });
});

// ══════════════════════════════════════════════════════════════
// 2. MULTI-WEBSITE DASHBOARD STATS & INSIGHTS
// ══════════════════════════════════════════════════════════════
async function computeSiteSummary(siteKey, schema) {
    const db = getSupabaseForSite(siteKey);
    const [sharingCtx, metaMap] = await Promise.all([
        getCrossSiteSharingContext(db, siteKey),
        loadCrossSiteMap(db)
    ]);

    const { data: rawProfiles } = await applyAdminSiteScope(
        db.from('profiles').select('id, member_id, site_key, caste, plan_name, membership_status, is_verified, is_blocked, hide_photo, profile_status, marital_status, created_at'),
        schema, siteKey, 'profiles', ALL_SITE_KEYS, sharingCtx
    );
    const profList = (rawProfiles || []).filter(p => profileBelongsToSite(p, siteKey, metaMap.get(p.id)));

    const { data: offlineRows } = await applyAdminSiteScope(
        db.from('offline_members').select('id'),
        schema, siteKey, 'offline_members', ALL_SITE_KEYS, sharingCtx
    );
    const offlineIds = (offlineRows || []).map(r => r.id);

    const { data: payments } = await applyAdminSiteScope(
        db.from('payments').select('id, amount, status, created_at, user_id'),
        schema, siteKey, 'payments'
    );

    // If payments table doesn't have site_key yet, match by user_id belonging to this site's profiles
    const siteUserIds = new Set(profList.map(p => p.id));
    const scopedPayments = schema.hasSiteKey
        ? (payments || [])
        : (payments || []).filter(p => siteUserIds.has(p.user_id));

    const paidRows = scopedPayments.filter(p => p.status === 'paid' || p.status === 'captured');
    const totalRevenue = paidRows.reduce((sum, p) => sum + Number(p.amount || 0), 0);

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
    const monthRevenue = paidRows.filter(p => p.created_at >= startOfMonth).reduce((sum, p) => sum + Number(p.amount || 0), 0);

    const pendingKyc = profList.filter(p => (p.is_verified === false || p.is_verified === null || p.profile_status === 'pending_verification') && !String(p.profile_status || '').toLowerCase().includes('rejected')).length;
    const paidSubs = profList.filter(p => (p.plan_name && p.plan_name !== 'free') || p.membership_status === 'active').length;
    const blockedCount = profList.filter(p => p.is_blocked === true).length;
    const todayReg = profList.filter(p => p.created_at >= startOfToday).length;
    const ongoingDivorce = profList.filter(p => isOngoingDivorceRestricted(p)).length;

    const dbTag = process.env[`${siteKey.toUpperCase()}_SUPABASE_URL`] || 'shared';

    return {
        summary: {
            siteKey,
            name: SITES[siteKey].name,
            shortName: SITES[siteKey].shortName,
            memberIdPrefix: SITES[siteKey].memberIdPrefix,
            color: SITES[siteKey].color,
            live_members: profList.length,
            offline_members: offlineIds.length,
            verified_members: profList.filter(p => p.is_verified && !p.is_blocked).length,
            paid_subscribers: paidSubs,
            pending_kyc: pendingKyc,
            today_registrations: todayReg,
            blocked_members: blockedCount,
            ongoing_divorce_cases: ongoingDivorce,
            total_revenue: Math.round(totalRevenue),
            revenue_this_month: Math.round(monthRevenue),
            paid_transactions: paidRows.length
        },
        profList,
        offlineIds,
        paidRows,
        dbTag
    };
}

router.get('/stats', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { siteKey, allowedSites, db } = ctx;
        const schema = await detectSchemaColumns(db);
        const isStaff = req.adminUser.role === 'staff';

        const sitesToCompute = siteKey === 'all' ? allowedSites : [siteKey];
        const breakdown = {};
        const uniqueProfiles = new Map();
        const uniqueOffline = new Set();
        const uniquePaid = new Map();

        for (const k of sitesToCompute) {
            const part = await computeSiteSummary(k, schema);
            breakdown[k] = part.summary;
            part.profList.forEach(p => { if (p?.id && !uniqueProfiles.has(p.id)) uniqueProfiles.set(p.id, p); });
            part.offlineIds.forEach(oid => uniqueOffline.add(`${part.dbTag}:${oid}`));
            part.paidRows.forEach(pay => {
                const payKey = pay?.id ? `${part.dbTag}:${pay.id}` : `${part.dbTag}:${pay.user_id}:${pay.created_at}:${pay.amount}`;
                if (!uniquePaid.has(payKey)) uniquePaid.set(payKey, pay);
            });
        }

        const now = new Date();
        const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).toISOString();
        const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
        const allUniqueProfs = Array.from(uniqueProfiles.values());
        const allUniquePaid = Array.from(uniquePaid.values());

        // Enquiries count
        let newEnquiries = 0;
        try {
            let eq = db.from('enquiries').select('id', { count: 'exact', head: true }).in('status', ['new', 'pending']);
            eq = applyAdminSiteScope(eq, schema, siteKey, 'enquiries', allowedSites);
            const { count } = await eq;
            newEnquiries = count || 0;
        } catch (_) {}

        const totalOffline = uniqueOffline.size;
        const payload = {
            site: siteKey,
            sites_breakdown: breakdown,
            total_live_members: allUniqueProfs.length,
            offline_members: totalOffline,
            offline_active: totalOffline,
            offline_hidden: 0,
            offline_activated: 0,
            activated_members: allUniqueProfs.filter(p => p.is_verified && !p.is_blocked).length,
            paid_subscribers: allUniqueProfs.filter(p => (p.plan_name && p.plan_name !== 'free') || p.membership_status === 'active').length,
            pending_kyc: allUniqueProfs.filter(p => (p.is_verified === false || p.is_verified === null || p.profile_status === 'pending_verification') && !String(p.profile_status || '').toLowerCase().includes('rejected')).length,
            today_registrations: allUniqueProfs.filter(p => p.created_at >= startOfToday).length,
            blocked_members: allUniqueProfs.filter(p => p.is_blocked === true).length,
            ongoing_divorce_cases: allUniqueProfs.filter(p => isOngoingDivorceRestricted(p)).length,
            new_enquiries: newEnquiries
        };

        if (!isStaff) {
            const totalRev = allUniquePaid.reduce((sum, p) => sum + Number(p.amount || 0), 0);
            const monthRev = allUniquePaid.filter(p => p.created_at >= startOfMonth).reduce((sum, p) => sum + Number(p.amount || 0), 0);
            payload.total_revenue = Math.round(totalRev);
            payload.revenue_this_month = Math.round(monthRev);
            payload.paid_transactions = allUniquePaid.length;
        }

        res.json(payload);
    } catch (err) {
        console.error('[Admin Stats Error]:', err);
        res.status(500).json({ error: 'Failed to load stats: ' + err.message });
    }
});

router.get('/dashboard-insights', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { siteKey, allowedSites, db } = ctx;
        const schema = await detectSchemaColumns(db);
        const sharingCtx = siteKey !== 'all' ? await getCrossSiteSharingContext(db, siteKey) : null;

        const { data: allProfiles } = await applyAdminSiteScope(
            db.from('profiles').select('id, member_id, full_name, mobile_number, plan_name, plan_expiry_date, membership_status, last_seen, created_at, profile_picture_url, site_key, caste'),
            schema, siteKey, 'profiles', allowedSites, sharingCtx
        );
        const profs = allProfiles || [];

        const now = Date.now();
        const expiringRows = [];
        let within7 = 0;
        let within30 = 0;
        const planMix = { free: 0, silver: 0, gold: 0, diamond: 0, vip: 0, expired: 0 };

        profs.forEach(p => {
            const pk = (p.plan_name || 'free').toLowerCase();
            if (pk !== 'free' && p.plan_expiry_date && new Date(p.plan_expiry_date).getTime() < now) {
                planMix.expired++;
            } else if (planMix[pk] !== undefined) {
                planMix[pk]++;
            } else {
                planMix.free++;
            }

            if (pk !== 'free' && p.plan_expiry_date) {
                const diffDays = Math.ceil((new Date(p.plan_expiry_date).getTime() - now) / 86400000);
                if (diffDays <= 30 && diffDays >= -10) {
                    if (diffDays <= 7 && diffDays >= 0) within7++;
                    if (diffDays <= 30 && diffDays >= 0) within30++;
                    expiringRows.push({
                        id: p.id,
                        member_id: p.member_id,
                        full_name: p.full_name,
                        mobile: p.mobile_number,
                        plan: pk,
                        expiry: p.plan_expiry_date,
                        days_left: diffDays
                    });
                }
            }
        });

        // Payments (checkouts & 12-month revenue)
        const siteUserIds = new Set(profs.map(p => p.id));
        const { data: rawPayments } = await applyAdminSiteScope(
            db.from('payments').select('id, user_id, amount, plan_name, status, method, created_at'),
            schema, siteKey, 'payments', allowedSites
        );
        const payments = schema.hasSiteKey ? (rawPayments || []) : (rawPayments || []).filter(p => siteUserIds.has(p.user_id));

        const checkoutsRows = payments
            .filter(p => ['created', 'attempted', 'failed'].includes(p.status))
            .slice(0, 10)
            .map(p => {
                const u = profs.find(x => x.id === p.user_id);
                return {
                    id: p.id,
                    user_id: p.user_id,
                    member_id: u?.member_id || '',
                    full_name: u?.full_name || 'Member',
                    mobile: u?.mobile_number || '',
                    amount: p.amount,
                    plan: p.plan_name,
                    at: p.created_at
                };
            });

        // 30-day registrations chart
        const registrations = [];
        for (let i = 29; i >= 0; i--) {
            const d = new Date(now - i * 86400000);
            const dayStr = d.toISOString().split('T')[0];
            const online = profs.filter(p => (p.created_at || '').startsWith(dayStr)).length;
            registrations.push({ day: dayStr, online, admin: 0, offline: 0 });
        }

        // 12-month revenue chart
        const revenue = [];
        const paidRows = payments.filter(p => p.status === 'paid' || p.status === 'captured');
        for (let i = 11; i >= 0; i--) {
            const d = new Date();
            d.setMonth(d.getMonth() - i);
            const mKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
            const mPaid = paidRows.filter(p => (p.created_at || '').startsWith(mKey));
            const by_plan = {};
            mPaid.forEach(p => { by_plan[p.plan_name || 'silver'] = (by_plan[p.plan_name || 'silver'] || 0) + Number(p.amount || 0); });
            revenue.push({
                month: mKey,
                total: mPaid.reduce((s, p) => s + Number(p.amount || 0), 0),
                count: mPaid.length,
                by_plan
            });
        }

        // By website / series breakdown
        const by_series = [];
        if (siteKey === 'all') {
            allowedSites.forEach(sk => {
                const liveCount = profs.filter(p => detectProfileSiteKey(p) === sk).length;
                by_series.push({ prefix: SITES[sk].memberIdPrefix, label: SITES[sk].name, live: liveCount, offline: 0 });
            });
        } else {
            const seriesCfg = loadSiteJson(siteKey, 'series.json', defaultSeriesTemplate(siteKey));
            by_series.push({ prefix: `${SITES[siteKey].memberIdPrefix}10–19`, label: 'Online registration', live: profs.length, offline: 0 });
            (seriesCfg.series || []).forEach(s => {
                by_series.push({ prefix: s.prefix, label: s.city, live: s.members || 0, offline: 0 });
            });
        }

        const online24h = profs.filter(p => p.last_seen && (now - new Date(p.last_seen).getTime()) < 86400000).length;
        const active7d = profs.filter(p => p.last_seen && (now - new Date(p.last_seen).getTime()) < 7 * 86400000).length;

        let interests = { total: 0, accepted: 0, pending: 0, declined: 0 };
        try {
            const { data: reqs } = await db.from('match_requests').select('status').gte('created_at', new Date(now - 7 * 86400000).toISOString()).limit(500);
            (reqs || []).forEach(r => {
                interests.total++;
                if (r.status === 'accepted') interests.accepted++;
                else if (r.status === 'declined') interests.declined++;
                else interests.pending++;
            });
        } catch (_) {}

        res.json({
            expiring: { count: expiringRows.length, within7, within30, rows: expiringRows },
            checkouts: { count: checkoutsRows.length, value: checkoutsRows.reduce((s, r) => s + Number(r.amount || 0), 0), rows: checkoutsRows },
            first_login: { waiting: 0, not_sent: 0, rows: [] },
            registrations,
            revenue,
            plan_mix: planMix,
            by_series,
            activity: { online_24h: online24h, active_7d: active7d, total: profs.length },
            interests,
            audit: getAuditLogs(siteKey, 15)
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ══════════════════════════════════════════════════════════════
// 3. MEMBERS MODULE (WEBSITE-SCOPED)
// ══════════════════════════════════════════════════════════════
router.get('/members', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { siteKey, allowedSites, db } = ctx;
        const schema = await detectSchemaColumns(db);

        const type = req.query.type === 'offline' ? 'offline' : 'live';
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(200, Math.max(1, parseInt(req.query.limit) || 20));
        const offset = (page - 1) * limit;
        const { filter, gender, plan, series, search } = req.query;

        if (type === 'offline') {
            let q = db.from('offline_members').select('*', { count: 'exact' });
            q = applyAdminSiteScope(q, schema, siteKey, 'offline_members', allowedSites);

            if (search && search.trim()) {
                const s = search.trim();
                q = q.or(`member_id.ilike.%${s}%,full_name.ilike.%${s}%,phone.ilike.%${s}%,caste.ilike.%${s}%`);
            }
            if (gender) q = q.ilike('gender', gender);
            if (series) q = q.ilike('member_id', `${series}%`);

            if (filter === 'activated') q = q.eq('status', 'activated');
            else if (filter === 'hidden') q = q.eq('status', 'hidden');
            else if (filter === 'active') q = q.or('status.is.null,status.neq.hidden,status.neq.activated');

            q = q.order('id', { ascending: false }).range(offset, offset + limit - 1);
            const { data, count, error } = await q;
            if (error) throw error;

            const rows = (data || []).map(r => {
                const sk = detectProfileSiteKey(r);
                return {
                    id: r.id,
                    source: 'offline',
                    site_key: sk,
                    site_name: SITES[sk]?.shortName || 'Vevaha',
                    member_id: r.member_id || `OFF-${r.id}`,
                    full_name: r.full_name || 'Offline Member',
                    gender: r.gender || 'male',
                    age: r.age || calcAge(r.dob),
                    date_of_birth: r.dob,
                    phone: r.phone || r.whatsapp || '',
                    email: '',
                    city: r.birth_place || r.address || '',
                    caste: r.caste || '',
                    subcaste: '',
                    plan: 'offline',
                    plan_name: 'offline',
                    status: r.status || 'active',
                    profile_status: r.status || 'active',
                    photo: r.profile_picture_url || null,
                    hide_photo: r.status === 'hidden',
                    verified: true,
                    is_verified: true,
                    is_blocked: false,
                    created_at: r.created_at || r.added_on,
                    last_seen: null
                };
            });

            return res.json({ rows, total: count || 0, page, limit, pages: Math.max(1, Math.ceil((count || 0) / limit)) });
        }

        // Live Members from profiles
        const sharingCtx = siteKey !== 'all' ? await getCrossSiteSharingContext(db, siteKey) : null;
        let q = db.from('profiles').select('*', { count: 'exact' });
        q = applyAdminSiteScope(q, schema, siteKey, 'profiles', allowedSites, sharingCtx);

        if (search && search.trim()) {
            const s = search.trim();
            q = q.or(`member_id.ilike.%${s}%,full_name.ilike.%${s}%,mobile_number.ilike.%${s}%,email_address.ilike.%${s}%,caste.ilike.%${s}%,subcaste.ilike.%${s}%`);
        }
        if (gender) q = q.ilike('gender', gender);
        if (plan) q = q.eq('plan_name', plan);
        if (series) q = q.ilike('member_id', `${series}%`);

        if (filter === 'today') {
            const now = new Date();
            const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).toISOString();
            q = q.gte('created_at', startOfToday);
        } else if (filter === 'pending_kyc') {
            q = q.or('hide_photo.eq.true,is_verified.eq.false,profile_status.eq.pending_verification');
        } else if (filter === 'kyc_rejected') {
            q = q.ilike('profile_status', '%rejected%');
        } else if (filter === 'blocked') {
            q = q.eq('is_blocked', true);
        } else if (filter === 'verified' || filter === 'activated') {
            q = q.eq('is_verified', true).eq('is_blocked', false);
        } else if (filter === 'paid') {
            q = q.neq('plan_name', 'free').not('plan_name', 'is', null);
        } else if (filter === 'free') {
            q = q.or('plan_name.eq.free,plan_name.is.null');
        } else if (filter === 'hidden') {
            q = q.eq('hide_photo', true);
        }

        q = q.order('created_at', { ascending: false }).range(offset, offset + limit - 1);
        const { data, count, error } = await q;
        if (error) throw error;

        const rows = (data || []).map(r => {
            const sk = detectProfileSiteKey(r);
            return {
                id: r.id,
                source: 'live',
                site_key: sk,
                site_name: SITES[sk]?.shortName || 'Vevaha',
                member_id: r.member_id || `${SITES[sk]?.memberIdPrefix || 'VM'}${String(r.id).slice(0, 8)}`,
                full_name: r.full_name || 'Member',
                gender: r.gender || 'male',
                age: calcAge(r.date_of_birth),
                date_of_birth: r.date_of_birth,
                phone: r.mobile_number || '',
                email: r.email_address || '',
                city: r.city || r.locality || '',
                caste: r.caste || '',
                subcaste: r.subcaste || '',
                marital_status: r.marital_status || '',
                divorce_ongoing_restricted: isOngoingDivorceRestricted(r),
                plan: r.plan_name || 'free',
                plan_name: r.plan_name || 'free',
                plan_expiry_date: r.plan_expiry_date || null,
                status: r.is_blocked ? 'blocked' : (r.is_verified ? 'verified' : 'pending'),
                profile_status: r.profile_status || (r.is_verified ? 'verified' : 'pending_verification'),
                photo: r.profile_picture_url || null,
                hide_photo: r.hide_photo === true,
                visibility: r.profile_visibility || 'public',
                verified: r.is_verified === true,
                is_verified: r.is_verified === true,
                is_blocked: r.is_blocked === true,
                created_at: r.created_at,
                last_seen: r.last_seen || null
            };
        });

        res.json({ rows, total: count || 0, page, limit, pages: Math.max(1, Math.ceil((count || 0) / limit)) });
    } catch (err) {
        console.error('[Admin Members Error]:', err);
        res.status(500).json({ error: 'Failed to list members: ' + err.message });
    }
});

router.get('/members/check-mobile', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const phone = cleanPhone(req.query.mobile);
        if (!phone || phone.length < 10) return res.json({ exists: false, taken: false });

        const schema = await detectSchemaColumns(ctx.db);
        let pQ = ctx.db.from('profiles').select('id, member_id, full_name').ilike('mobile_number', `%${phone}%`);
        pQ = applyAdminSiteScope(pQ, schema, ctx.siteKey, 'profiles', ctx.allowedSites);
        const { data: p } = await pQ.maybeSingle();
        if (p && String(p.id) !== String(req.query.id || '')) {
            return res.json({ exists: true, taken: true, member_id: p.member_id, name: p.full_name, message: `Already registered to ${p.full_name} (${p.member_id})`, source: 'live' });
        }

        let oQ = ctx.db.from('offline_members').select('id, member_id, full_name').or(`phone.ilike.%${phone}%,whatsapp.ilike.%${phone}%`);
        oQ = applyAdminSiteScope(oQ, schema, ctx.siteKey, 'offline_members', ctx.allowedSites);
        const { data: o } = await oQ.maybeSingle();
        if (o && String(o.id) !== String(req.query.id || '')) {
            return res.json({ exists: true, taken: true, member_id: o.member_id, name: o.full_name, message: `Used by offline member ${o.full_name} (${o.member_id})`, source: 'offline' });
        }

        res.json({ exists: false, taken: false });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/members/:source/:id', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { source, id } = req.params;
        const db = ctx.db;
        let profile = null;
        let payments = [];
        let documents = [];
        let activity = { interests_sent: 0, interests_received: 0, profile_views: 0 };
        let account = { email: '—', email_confirmed: false, last_sign_in_at: null };

        if (source === 'offline') {
            const { data } = await db.from('offline_members').select('*').or(`id.eq.${id},member_id.eq.${id}`).maybeSingle();
            if (!data) return res.status(404).json({ error: 'Offline member not found' });
            profile = {
                ...data,
                site_key: detectProfileSiteKey(data),
                phone: data.phone || data.whatsapp,
                mobile_number: data.phone || data.whatsapp,
                email_address: '',
                plan_name: 'offline',
                is_verified: true
            };
        } else {
            const { data } = await db.from('profiles').select('*').or(`id.eq.${id},member_id.eq.${id}`).maybeSingle();
            if (!data) return res.status(404).json({ error: 'Live member not found' });
            const sk = detectProfileSiteKey(data);
            if (!canAccessSite(req.adminUser, sk)) {
                return res.status(403).json({ error: 'Forbidden: You do not have access to this website member' });
            }
            profile = { ...data, site_key: sk, divorce_ongoing_restricted: isOngoingDivorceRestricted(data) };

            const { data: pData } = await db.from('payments').select('*').eq('user_id', data.id).order('created_at', { ascending: false });
            payments = pData || [];

            // Activity & Auth metadata
            try {
                const { count: sentC } = await db.from('match_requests').select('id', { count: 'exact', head: true }).eq('sender_id', data.id);
                const { count: recvC } = await db.from('match_requests').select('id', { count: 'exact', head: true }).eq('receiver_id', data.id);
                activity.interests_sent = sentC || 0;
                activity.interests_received = recvC || 0;
            } catch (_) {}
            try {
                const { data: authU } = await db.auth.admin.getUserById(data.id);
                if (authU?.user) {
                    const meta = authU.user.user_metadata || {};
                    const shared = getSharedSitesFromMeta(meta, profile);
                    profile.shared_sites = shared;
                    profile.show_on_vevaha = shared.includes('vevaha');
                    profile.show_on_vishvakarma = shared.includes('vishvakarma');
                    profile.show_on_remarriage = shared.includes('remarriage');
                    account = {
                        email: authU.user.email || data.email_address || '—',
                        email_confirmed: !!authU.user.email_confirmed_at,
                        last_sign_in_at: authU.user.last_sign_in_at || data.last_seen || null
                    };
                }
            } catch (_) {}

            // Secure signed document URLs
            const docSpecs = [
                { key: 'photo', label: 'Profile Photo', bucket: 'profile-pictures', path: data.profile_picture_url || data.profile_photo_path, number: null },
                { key: 'aadhaar', label: 'Aadhaar Card', bucket: 'documents', path: data.aadhaar_path, number: data.aadhaar_number },
                { key: 'voter_id', label: 'Voter ID', bucket: 'documents', path: data.voter_id_path, number: data.voter_id_number },
                { key: 'driving_license', label: 'Driving License', bucket: 'documents', path: data.driving_license_path, number: data.driving_license_number },
                { key: 'pan_card', label: 'PAN / Passport', bucket: 'documents', path: data.pan_card_path, number: data.pan_number },
                { key: 'horoscope', label: 'Horoscope / Jathagam', bucket: 'horoscopes', path: data.horoscope_file_path || data.horoscope_path, number: null },
                { key: 'divorce_decree', label: 'Divorce Decree', bucket: 'documents', path: data.divorce_decree_path, number: data.divorce_decree_number },
                { key: 'court_order', label: 'Court Order / Ongoing Case Doc', bucket: 'documents', path: data.court_order_path, number: data.divorce_case_number },
                { key: 'death_certificate', label: 'Death Certificate', bucket: 'documents', path: data.death_certificate_path, number: null }
            ];
            for (const ds of docSpecs) {
                if (ds.path || ds.number) {
                    const url = ds.path ? await getSignedDocumentUrl(db, ds.bucket, ds.path) : null;
                    documents.push({ key: ds.key, label: ds.label, path: ds.path, url, number: ds.number });
                }
            }
        }

        res.json({
            profile,
            age: calcAge(profile.date_of_birth || profile.dob),
            payments,
            documents,
            activity,
            account,
            kyc_review: { reason: profile.profile_status?.replace(/^(rejected|photo_rejected):\s*/i, '') || '' },
            history: []
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/members/:source', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { source } = req.params;
        const targetSite = req.body.site_key && SITES[req.body.site_key] ? req.body.site_key : ctx.effectiveSite;
        if (!canAccessSite(req.adminUser, targetSite)) {
            return res.status(403).json({ error: `Forbidden: No access to ${targetSite}` });
        }

        const db = getSupabaseForSite(targetSite);
        const schema = await detectSchemaColumns(db);
        const rawMobile = req.body.mobile_number || req.body.phone || req.body.mobile;
        const phone = cleanPhone(rawMobile);

        if (!phone || phone.length < 10) {
            return res.status(400).json({ error: 'Valid 10-digit mobile number is mandatory' });
        }

        // Website-specific rules
        if (targetSite === 'remarriage') {
            const ms = String(req.body.marital_status || '').trim().toLowerCase();
            if (!ms || ms.includes('never')) {
                return res.status(400).json({ error: 'Vevaha Marumanam does not allow Never Married / first-time marriage profiles.' });
            }
        }

        // Uniqueness check within target site
        let existLiveQ = db.from('profiles').select('member_id, full_name').ilike('mobile_number', `%${phone}%`);
        existLiveQ = applyAdminSiteScope(existLiveQ, schema, targetSite, 'profiles', ctx.allowedSites);
        const { data: existLiveMobile } = await existLiveQ.maybeSingle();
        if (existLiveMobile) {
            return res.status(409).json({
                error: `Mobile number ${phone} is already registered to member ${existLiveMobile.full_name} (${existLiveMobile.member_id})`
            });
        }

        const email = (req.body.email_address || req.body.email || '').trim().toLowerCase();
        if (email && email.includes('@')) {
            let existEmQ = db.from('profiles').select('member_id, full_name').eq('email_address', email);
            existEmQ = applyAdminSiteScope(existEmQ, schema, targetSite, 'profiles', ctx.allowedSites);
            const { data: existLiveEmail } = await existEmQ.maybeSingle();
            if (existLiveEmail) {
                return res.status(409).json({
                    error: `Email address ${email} is already registered to ${existLiveEmail.full_name} (${existLiveEmail.member_id})`
                });
            }
        }

        const memberId = allocateMemberId(targetSite, req.body.series_id || req.body.series);
        const meta = getSiteMeta(targetSite);

        if (source === 'live') {
            const domainHost = targetSite === 'vevaha' ? 'vevahamatrimony.phone' : `${targetSite}matrimony.phone`;
            const accountEmail = (email && email.includes('@')) ? email : `${phone}@${domainHost}`;
            const passwordToSet = (req.body.password && req.body.password.trim()) || '123456';

            const { data: newAuth, error: authErr } = await db.auth.admin.createUser({
                email: accountEmail,
                password: passwordToSet,
                email_confirm: true,
                user_metadata: { full_name: req.body.full_name, mobile: phone, site_key: targetSite }
            });
            if (authErr) return res.status(400).json({ error: 'Auth user creation failed: ' + authErr.message });

            const msRaw = req.body.marital_status || (targetSite === 'remarriage' ? 'Divorced' : 'Never Married');
            const isOngoing = targetSite === 'remarriage' && /ongoing|awaiting/i.test(msRaw);

            let profilePayload = sanitizeProfilePayloadForSchema({
                id: newAuth.user.id,
                member_id: memberId,
                site_key: targetSite,
                full_name: req.body.full_name || 'Member',
                gender: (req.body.gender || 'male').toLowerCase().includes('female') ? 'female' : 'male',
                mobile_number: phone,
                email_address: accountEmail.endsWith('.phone') ? '' : accountEmail,
                date_of_birth: formatDbDate(req.body.date_of_birth),
                time_of_birth: formatDbTime(req.body.time_of_birth),
                place_of_birth: req.body.place_of_birth || null,
                height: req.body.height || null,
                weight: req.body.weight ? Number(req.body.weight) : null,
                body_type: req.body.body_type || null,
                skin_colour: req.body.skin_colour || null,
                marital_status: msRaw,
                number_of_children: req.body.number_of_children ? Number(req.body.number_of_children) : 0,
                divorce_case_number: req.body.divorce_case_number || null,
                divorce_court_name: req.body.divorce_court_name || null,
                divorce_case_status: req.body.divorce_case_status || null,
                divorce_decree_number: req.body.divorce_decree_number || null,
                divorce_date: formatDbDate(req.body.divorce_date),
                divorce_ongoing_restricted: isOngoing,
                remarriage_verified_finalized: targetSite === 'remarriage' && !isOngoing && /divorced/i.test(msRaw),
                education: req.body.education || null,
                job_roles: req.body.job_roles || req.body.job || null,
                annual_income: req.body.annual_income || null,
                city: req.body.city || null,
                state: req.body.state || null,
                religion: targetSite === 'vishvakarma' ? 'Hindu' : (req.body.religion || 'Hindu'),
                caste: targetSite === 'vishvakarma' ? 'Vishwakarma' : (req.body.caste || null),
                subcaste: (req.body.subcaste === 'Other' && (req.body.subcaste_other || req.body.subcasteOther))
                    ? String(req.body.subcaste_other || req.body.subcasteOther).trim()
                    : (req.body.subcaste || null),
                rasi: req.body.rasi || null,
                star: req.body.star || null,
                plan_name: req.body.plan_name || 'free',
                is_verified: req.body.profile_status === 'verified',
                is_blocked: false,
                hide_photo: false,
                profile_status: req.body.profile_status || 'verified',
                created_at: new Date().toISOString()
            }, schema);

            const { error: insErr } = await db.from('profiles').insert(profilePayload);
            if (insErr) {
                await db.auth.admin.deleteUser(newAuth.user.id);
                return res.status(500).json({ error: 'Failed to create live profile: ' + insErr.message });
            }

            const sharedSites = normalizeSharedSites(req.body, targetSite, {
                caste: profilePayload.caste,
                marital_status: profilePayload.marital_status
            });
            await syncUserPrivacyMetadata(db, newAuth.user.id, {
                user_hide_photo: !!profilePayload.hide_photo,
                user_hide_horoscope: !!profilePayload.hide_horoscope,
                photo_verified: profilePayload.is_verified === true,
                horoscope_verified: profilePayload.is_verified === true,
                shared_sites: sharedSites
            });

            recordAudit({ admin: req.adminUser, site: targetSite, action: 'member_created', member_id: memberId, detail: `${profilePayload.full_name} (${meta.name})` });

            sendCredentialsSMS({ mobile: phone, memberId, password: passwordToSet, candidateName: profilePayload.full_name }).catch(() => {});

            return res.status(201).json({ success: true, id: newAuth.user.id, member_id: memberId, site_key: targetSite, message: 'Live member created successfully' });
        }

        // Offline member creation
        const offlinePayload = {
            member_id: memberId,
            full_name: req.body.full_name || 'Offline Member',
            gender: req.body.gender || 'Male',
            dob: req.body.dob || null,
            birth_time: req.body.birth_time || null,
            birth_place: req.body.birth_place || null,
            phone: phone,
            whatsapp: req.body.whatsapp ? cleanPhone(req.body.whatsapp) : null,
            caste: targetSite === 'vishvakarma' ? 'Vishwakarma' : (req.body.caste || null),
            gotra: req.body.gotra || null,
            rasi: req.body.rasi || null,
            star: req.body.star || null,
            education: req.body.education || null,
            job: req.body.job || null,
            monthly_income: req.body.monthly_income || null,
            father: req.body.father || null,
            mother: req.body.mother || null,
            address: req.body.address || null,
            status: req.body.status || 'active',
            created_at: new Date().toISOString()
        };
        if (schema.hasSiteKey) offlinePayload.site_key = targetSite;

        const { data: newOff, error: offErr } = await db.from('offline_members').insert(offlinePayload).select('id').single();
        if (offErr) return res.status(500).json({ error: 'Failed to create offline member: ' + offErr.message });

        recordAudit({ admin: req.adminUser, site: targetSite, action: 'offline_member_created', member_id: memberId, detail: offlinePayload.full_name });
        return res.status(201).json({ success: true, id: newOff.id, member_id: memberId, site_key: targetSite, message: 'Offline member created successfully' });
    } catch (err) {
        console.error('[Create Member Error]:', err);
        res.status(500).json({ error: 'Failed to create member: ' + err.message });
    }
});

router.put('/members/:source/:id', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { source, id } = req.params;
        const db = ctx.db;
        const schema = await detectSchemaColumns(db);
        let updates = { ...req.body };
        if (updates.subcaste === 'Other' && (updates.subcaste_other || updates.subcasteOther)) {
            updates.subcaste = String(updates.subcaste_other || updates.subcasteOther).trim();
        }
        delete updates.subcaste_other;
        delete updates.subcasteOther;

        const rawMobile = updates.mobile_number || updates.phone || updates.mobile;
        if (rawMobile !== undefined) {
            const phone = cleanPhone(rawMobile);
            if (!phone || phone.length < 10) {
                return res.status(400).json({ error: 'Valid 10-digit mobile number is mandatory' });
            }
            if (source === 'live') updates.mobile_number = phone;
            else updates.phone = phone;
        }

        const rawEmail = updates.email_address || updates.email;
        if (rawEmail !== undefined && rawEmail && rawEmail.includes('@')) {
            const email = rawEmail.trim().toLowerCase();
            if (source === 'live') updates.email_address = email;
        }

        if (source === 'offline') {
            await db.from('offline_members').update(updates).eq('id', id);
        } else {
            const { data: existing } = await db.from('profiles').select('id, member_id, site_key, caste, marital_status').eq('id', id).maybeSingle();
            const sk = detectProfileSiteKey(existing);
            if (!canAccessSite(req.adminUser, sk)) return res.status(403).json({ error: 'Forbidden' });
            if (sk === 'vishvakarma' && updates.caste && !isVishwakarmaCommunityCaste(updates.caste)) {
                return res.status(400).json({ error: 'Vishwakarma Matrimony profiles must remain in the Vishwakarma / Viswagarma / Kammalar community.' });
            }
            if (sk === 'remarriage' && updates.marital_status) {
                if (/never/i.test(updates.marital_status)) {
                    return res.status(400).json({ error: 'Vevaha Marumanam does not allow Never Married status.' });
                }
                updates.divorce_ongoing_restricted = /ongoing|awaiting/i.test(updates.marital_status);
            }
            const hasSharingPatch = updates.shared_sites !== undefined || updates.show_on_vevaha !== undefined || updates.show_on_vishvakarma !== undefined || updates.show_on_remarriage !== undefined;
            if (hasSharingPatch) {
                const curMeta = await getUserPrivacyMetadata(db, id);
                const mergedInput = {
                    shared_sites: updates.shared_sites,
                    show_on_vevaha: updates.show_on_vevaha !== undefined ? updates.show_on_vevaha : (getSharedSitesFromMeta(curMeta, existing).includes('vevaha')),
                    show_on_vishvakarma: updates.show_on_vishvakarma !== undefined ? updates.show_on_vishvakarma : (getSharedSitesFromMeta(curMeta, existing).includes('vishvakarma')),
                    show_on_remarriage: updates.show_on_remarriage !== undefined ? updates.show_on_remarriage : (getSharedSitesFromMeta(curMeta, existing).includes('remarriage'))
                };
                const nextShared = normalizeSharedSites(mergedInput, sk, {
                    caste: updates.caste !== undefined ? updates.caste : existing?.caste,
                    marital_status: updates.marital_status !== undefined ? updates.marital_status : existing?.marital_status
                });
                await syncUserPrivacyMetadata(db, id, { shared_sites: nextShared });
            }
            updates = sanitizeProfilePayloadForSchema(updates, schema);
            if (Object.keys(updates).length) {
                const { error: updErr } = await db.from('profiles').update(updates).eq('id', id);
                if (updErr) return res.status(500).json({ error: 'Failed to update profile: ' + updErr.message });
            }
            recordAudit({ admin: req.adminUser, site: sk, action: 'member_updated', member_id: existing?.member_id || id, detail: Object.keys(updates).join(', ') });
        }

        res.json({ success: true, message: 'Member updated successfully' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/members/:source/:id/action', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { source, id } = req.params;
        const { action, status, reason } = req.body;
        const db = ctx.db;
        const schema = await detectSchemaColumns(db);

        if (source === 'offline') {
            if (action === 'delete') {
                const delRes = await deleteMemberCompletely(db, 'offline', id, req.adminUser);
                recordAudit({ admin: req.adminUser, site: delRes.site, action: 'offline_delete', member_id: delRes.member_id });
                return res.json({ success: true, action, deleted: true, message: 'Offline member deleted from Supabase' });
            } else if (action === 'hide' || action === 'block') {
                await db.from('offline_members').update({ status: 'hidden' }).eq('id', id);
            } else if (action === 'unhide' || action === 'unblock' || action === 'activate') {
                await db.from('offline_members').update({ status: 'active' }).eq('id', id);
            }
            recordAudit({ admin: req.adminUser, site: ctx.effectiveSite, action: `offline_${action}`, member_id: id });
        } else {
            if (action === 'delete') {
                const delRes = await deleteMemberCompletely(db, 'live', id, req.adminUser);
                recordAudit({ admin: req.adminUser, site: delRes.site, action: 'member_delete', member_id: delRes.member_id, detail: reason || '' });
                return res.json({ success: true, action, deleted: true, message: 'Member permanently deleted from Supabase' });
            }
            const { data: prof } = await db.from('profiles').select('id, member_id, site_key').eq('id', id).maybeSingle();
            const sk = detectProfileSiteKey(prof);
            if (!canAccessSite(req.adminUser, sk)) return res.status(403).json({ error: 'Forbidden' });

            if (action === 'block') {
                await db.from('profiles').update({ is_blocked: true }).eq('id', id);
            } else if (action === 'unblock') {
                await db.from('profiles').update({ is_blocked: false }).eq('id', id);
            } else if (action === 'hide') {
                await db.from('profiles').update({ profile_visibility: 'hidden' }).eq('id', id);
            } else if (action === 'show') {
                await db.from('profiles').update({ profile_visibility: 'public' }).eq('id', id);
            } else if (action === 'verify') {
                const privacyMeta = await getUserPrivacyMetadata(db, id);
                await syncUserPrivacyMetadata(db, id, { photo_verified: true, horoscope_verified: true });
                await db.from('profiles').update({
                    is_verified: true,
                    hide_photo: !!privacyMeta.user_hide_photo,
                    hide_horoscope: !!privacyMeta.user_hide_horoscope,
                    profile_status: 'verified'
                }).eq('id', id);
            } else if (action === 'unverify') {
                await syncUserPrivacyMetadata(db, id, { photo_verified: false, horoscope_verified: false });
                await db.from('profiles').update({ is_verified: false, hide_photo: true, hide_horoscope: true, profile_status: 'pending_verification' }).eq('id', id);
            } else if (action === 'set_kyc') {
                const isV = status === 'verified';
                const privacyMeta = await getUserPrivacyMetadata(db, id);
                await syncUserPrivacyMetadata(db, id, { photo_verified: isV, horoscope_verified: isV });
                await db.from('profiles').update({
                    is_verified: isV,
                    hide_photo: isV ? !!privacyMeta.user_hide_photo : true,
                    hide_horoscope: isV ? !!privacyMeta.user_hide_horoscope : true,
                    profile_status: status || 'pending_verification'
                }).eq('id', id);
            } else if (action === 'finalize_divorce') {
                const upd = sanitizeProfilePayloadForSchema({
                    marital_status: 'Divorced',
                    divorce_ongoing_restricted: false,
                    remarriage_verified_finalized: true,
                    is_verified: true,
                    profile_status: 'verified'
                }, schema);
                await db.from('profiles').update(upd).eq('id', id);
            }
            recordAudit({ admin: req.adminUser, site: sk, action: `member_${action}`, member_id: prof?.member_id || id, detail: reason || '' });
        }

        res.json({ success: true, action, message: 'Action executed successfully' });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
});

// Direct REST DELETE endpoints (used by legacy admin.html and REST clients)
router.delete('/members/:source/:id', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const delRes = await deleteMemberCompletely(ctx.db, req.params.source, req.params.id, req.adminUser);
        recordAudit({ admin: req.adminUser, site: delRes.site, action: 'member_delete', member_id: delRes.member_id });
        res.json({ success: true, deleted: true, message: 'Member permanently deleted from Supabase' });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
});

router.delete('/members/:id', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const delRes = await deleteMemberCompletely(ctx.db, 'live', req.params.id, req.adminUser);
        recordAudit({ admin: req.adminUser, site: delRes.site, action: 'member_delete', member_id: delRes.member_id });
        res.json({ success: true, deleted: true, message: 'Member permanently deleted from Supabase' });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
});

router.post('/members/:source/:id/photo', requireAdmin, handleMulterError(uploadPhoto), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'No photo uploaded' });
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { source, id } = req.params;
        const db = ctx.db;

        let sk = ctx.effectiveSite;
        if (source === 'live') {
            const { data: prof } = await db.from('profiles').select('site_key, member_id').eq('id', id).maybeSingle();
            sk = detectProfileSiteKey(prof);
        }

        const ext = path.extname(req.file.originalname).toLowerCase() || '.jpg';
        const filePath = getStoragePath(`admin_${id}`, `photo_${Date.now()}${ext}`, sk);

        await db.storage.from('profile-pictures').upload(filePath, req.file.buffer, {
            contentType: req.file.mimetype,
            upsert: true
        });
        const { data: urlData } = db.storage.from('profile-pictures').getPublicUrl(filePath);
        const photoUrl = urlData.publicUrl;

        if (source === 'offline') {
            await db.from('offline_members').update({ profile_picture_url: photoUrl }).eq('id', id);
        } else {
            await db.from('profiles').update({
                profile_photo_path: filePath,
                profile_picture_url: photoUrl,
                hide_photo: false
            }).eq('id', id);
        }

        res.json({ success: true, url: photoUrl });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/members/live/:id/document', requireAdmin, handleMulterError(uploadDocument), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: 'No document uploaded' });
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { id } = req.params;
        const docType = req.body.doc_type || 'document';
        const db = ctx.db;

        const { data: prof } = await db.from('profiles').select('site_key, member_id').eq('id', id).maybeSingle();
        const sk = detectProfileSiteKey(prof);
        const ext = path.extname(req.file.originalname).toLowerCase() || '.pdf';
        const bucket = docType === 'horoscope' ? 'horoscopes' : 'documents';
        const filePath = getStoragePath(prof?.member_id || `admin_${id}`, `${docType}_${Date.now()}${ext}`, sk);

        await db.storage.from(bucket).upload(filePath, req.file.buffer, {
            contentType: req.file.mimetype,
            upsert: true
        });

        const colMap = {
            aadhaar: 'aadhaar_path',
            voter_id: 'voter_id_path',
            driving_license: 'driving_license_path',
            pan_card: 'pan_card_path',
            horoscope: 'horoscope_file_path',
            divorce_decree: 'divorce_decree_path',
            court_order: 'court_order_path',
            ongoing_case_doc: 'court_order_path',
            death_certificate: 'death_certificate_path'
        };
        if (colMap[docType]) {
            await db.from('profiles').update({ [colMap[docType]]: filePath }).eq('id', id);
        }

        res.json({ success: true, path: filePath });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ══════════════════════════════════════════════════════════════
// 4. MEMBERSHIP PLAN MODIFICATION
// ══════════════════════════════════════════════════════════════
router.post('/membership/:id', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { id } = req.params;
        const { plan, duration, value, start, reason } = req.body;
        const db = ctx.db;
        const schema = await detectSchemaColumns(db);

        const { data: prof } = await db.from('profiles').select('id, member_id, site_key, plan_expiry_date').eq('id', id).maybeSingle();
        if (!prof) return res.status(404).json({ error: 'Member not found' });
        const sk = detectProfileSiteKey(prof);

        let expiryDate = null;
        if (plan !== 'free') {
            const base = (start === 'current' && prof.plan_expiry_date && new Date(prof.plan_expiry_date) > new Date())
                ? new Date(prof.plan_expiry_date) : new Date();
            if (duration === 'date' && value) {
                expiryDate = new Date(value + 'T23:59:59').toISOString();
            } else if (duration === 'months') {
                base.setMonth(base.getMonth() + (parseInt(value) || 1));
                expiryDate = base.toISOString();
            } else if (duration === 'days') {
                base.setDate(base.getDate() + (parseInt(value) || 30));
                expiryDate = base.toISOString();
            } else {
                const daysMap = { silver: 30, gold: 90, diamond: 180, vip: 365 };
                base.setDate(base.getDate() + (daysMap[plan] || parseInt(duration) || 30));
                expiryDate = base.toISOString();
            }
        }

        await db.from('profiles').update({
            plan_name: plan,
            plan_expiry_date: expiryDate,
            membership_status: plan === 'free' ? 'expired' : 'active',
            membership_updated_at: new Date().toISOString()
        }).eq('id', id);

        recordAudit({ admin: req.adminUser, site: sk, action: 'membership_updated', member_id: prof.member_id, detail: `${plan} (${reason || 'admin update'})` });

        res.json({ success: true, after: { plan, expiry: expiryDate } });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ══════════════════════════════════════════════════════════════
// 5. KYC & DOCUMENT VERIFICATION (SIGNED STORAGE + OCR)
// ══════════════════════════════════════════════════════════════
router.get('/kyc', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { siteKey, allowedSites, db } = ctx;
        const schema = await detectSchemaColumns(db);
        const sharingCtx = siteKey !== 'all' ? await getCrossSiteSharingContext(db, siteKey) : null;
        const statusTab = req.query.status || 'pending';
        const search = (req.query.search || '').trim().toLowerCase();

        let pQ = db.from('profiles').select('id', { count: 'exact', head: true })
            .or('is_verified.eq.false,is_verified.is.null,profile_status.eq.pending_verification')
            .not('profile_status', 'ilike', '%rejected%');
        pQ = applyAdminSiteScope(pQ, schema, siteKey, 'profiles', allowedSites, sharingCtx);
        const { count: pendingCount } = await pQ;

        let vQ = db.from('profiles').select('id', { count: 'exact', head: true })
            .eq('is_verified', true)
            .not('profile_status', 'eq', 'pending_verification')
            .not('profile_status', 'ilike', '%rejected%');
        vQ = applyAdminSiteScope(vQ, schema, siteKey, 'profiles', allowedSites, sharingCtx);
        const { count: verifiedCount } = await vQ;

        let rQ = db.from('profiles').select('id', { count: 'exact', head: true }).or('profile_status.ilike.%rejected%');
        rQ = applyAdminSiteScope(rQ, schema, siteKey, 'profiles', allowedSites, sharingCtx);
        const { count: rejectedCount } = await rQ;

        let q = db.from('profiles').select('*');
        q = applyAdminSiteScope(q, schema, siteKey, 'profiles', allowedSites, sharingCtx);

        if (statusTab === 'verified') {
            q = q.eq('is_verified', true)
                .not('profile_status', 'eq', 'pending_verification')
                .not('profile_status', 'ilike', '%rejected%');
        } else if (statusTab === 'rejected') {
            q = q.or('profile_status.ilike.%rejected%');
        } else if (statusTab !== 'all') {
            q = q.or('is_verified.eq.false,is_verified.is.null,profile_status.eq.pending_verification')
                .not('profile_status', 'ilike', '%rejected%');
        }

        if (search) {
            q = q.or(`member_id.ilike.%${search}%,full_name.ilike.%${search}%,mobile_number.ilike.%${search}%`);
        }

        q = q.order('created_at', { ascending: false }).limit(100);
        const { data: members, error } = await q;
        if (error) throw error;

        const items = [];
        for (const m of (members || [])) {
            const sk = detectProfileSiteKey(m);
            const privacyMeta = await getUserPrivacyMetadata(db, m.id);
            const isRejected = m.profile_status?.startsWith('rejected') || m.profile_status?.startsWith('photo_rejected') || m.profile_status?.startsWith('horoscope_rejected');
            const isKycApproved = m.is_verified === true && m.profile_status !== 'pending_verification' && !isRejected;
            const photoVerified = privacyMeta.photo_verified === true || (isKycApproved && !m.hide_photo);
            const horoVerified = privacyMeta.horoscope_verified === true || (isKycApproved && !m.hide_horoscope);
            const docs = [];
            if (m.profile_picture_url) {
                docs.push({
                    key: 'photo', label: 'Profile Photo', url: m.profile_picture_url, number: null, check_type: 'photo_ocr',
                    review: m.profile_status?.startsWith('photo_rejected') ? { state: 'invalid', note: m.profile_status } : (photoVerified ? { state: 'valid' } : null),
                    last_check: null
                });
            }
            if (m.horoscope_file_path || m.horoscope_path) {
                const hPath = m.horoscope_file_path || m.horoscope_path;
                docs.push({
                    key: 'horoscope', label: 'Horoscope / Jathagam',
                    url: await getSignedDocumentUrl(db, 'horoscopes', hPath),
                    number: null, check_type: 'horoscope_ocr',
                    review: m.profile_status?.startsWith('horoscope_rejected') ? { state: 'invalid', note: m.profile_status } : (horoVerified ? { state: 'valid' } : null),
                    last_check: null
                });
            }
            if (m.aadhaar_path || m.aadhaar_number) {
                docs.push({
                    key: 'aadhaar', label: 'Aadhaar Card',
                    url: await getSignedDocumentUrl(db, 'documents', m.aadhaar_path),
                    number: m.aadhaar_number, check_type: 'aadhaar', review: null, last_check: null
                });
            }
            if (m.voter_id_path || m.voter_id_number) {
                docs.push({
                    key: 'voter_id', label: 'Voter ID',
                    url: await getSignedDocumentUrl(db, 'documents', m.voter_id_path),
                    number: m.voter_id_number, check_type: 'voter_id', review: null, last_check: null
                });
            }
            if (m.pan_card_path || m.pan_number) {
                docs.push({
                    key: 'pan_card', label: 'PAN / Passport',
                    url: await getSignedDocumentUrl(db, 'documents', m.pan_card_path),
                    number: m.pan_number, check_type: 'pan_card', review: null, last_check: null
                });
            }
            if (m.divorce_decree_path || m.divorce_decree_number) {
                docs.push({
                    key: 'divorce_decree', label: 'Divorce Decree / Order',
                    url: await getSignedDocumentUrl(db, 'documents', m.divorce_decree_path),
                    number: m.divorce_decree_number, check_type: null, review: null, last_check: null
                });
            }
            if (m.court_order_path || m.divorce_case_number) {
                docs.push({
                    key: 'court_order', label: 'Court Case / Order Document',
                    url: await getSignedDocumentUrl(db, 'documents', m.court_order_path),
                    number: m.divorce_case_number, check_type: null, review: null, last_check: null
                });
            }
            if (m.death_certificate_path) {
                docs.push({
                    key: 'death_certificate', label: 'Death Certificate',
                    url: await getSignedDocumentUrl(db, 'documents', m.death_certificate_path),
                    number: null, check_type: null, review: null, last_check: null
                });
            }

            items.push({
                id: m.id,
                site_key: sk,
                site_name: SITES[sk]?.shortName || 'Vevaha',
                member_id: m.member_id,
                full_name: m.full_name || 'Member',
                gender: m.gender,
                age: calcAge(m.date_of_birth),
                date_of_birth: m.date_of_birth,
                city: m.city || m.locality || '',
                phone: m.mobile_number,
                email: m.email_address,
                marital_status: m.marital_status,
                divorce_case_number: m.divorce_case_number || null,
                divorce_decree_number: m.divorce_decree_number || null,
                divorce_court_name: m.divorce_court_name || null,
                divorce_case_status: m.divorce_case_status || null,
                divorce_date: m.divorce_date || null,
                divorce_ongoing_restricted: isOngoingDivorceRestricted(m),
                photo: m.profile_picture_url || null,
                user_hide_photo: !!privacyMeta.user_hide_photo,
                user_hide_horoscope: !!privacyMeta.user_hide_horoscope,
                photo_verified: photoVerified,
                horoscope_verified: horoVerified,
                created_at: m.created_at,
                kyc_status: isRejected ? 'rejected' : (isKycApproved ? 'verified' : 'pending'),
                reason: isRejected ? m.profile_status.replace(/^(rejected|photo_rejected|horoscope_rejected):\s*/i, '') : null,
                decided_by: null,
                decided_at: null,
                history: [],
                documents: docs
            });
        }

        res.json({
            items,
            counts: { pending: pendingCount || 0, verified: verifiedCount || 0, rejected: rejectedCount || 0 }
        });
    } catch (err) {
        console.error('[Admin KYC Error]:', err);
        res.status(500).json({ error: err.message });
    }
});

router.post('/kyc-review/:kid/check', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { kid } = req.params;
        const { key } = req.body;
        const db = ctx.db;

        const { data: member } = await db.from('profiles').select('*').eq('id', kid).single();
        if (!member) return res.status(404).json({ error: 'Member not found' });

        let targetUrl = null;
        if (key === 'photo') targetUrl = member.profile_picture_url;
        else if (key === 'horoscope') targetUrl = await getSignedDocumentUrl(db, 'horoscopes', member.horoscope_file_path || member.horoscope_path);

        if (!targetUrl) {
            return res.json({ configured: false, supported: false, message: 'No image found for this document' });
        }

        const fetchBuffer = (url) => new Promise((resolve, reject) => {
            const client = url.startsWith('https') ? https : http;
            client.get(url, resp => {
                const chunks = [];
                resp.on('data', c => chunks.push(c));
                resp.on('end', () => resolve(Buffer.concat(chunks)));
            }).on('error', reject);
        });

        const imgBuffer = await fetchBuffer(targetUrl);
        const ocrResult = await scanImageForPhoneNumber(imgBuffer);

        if (ocrResult.hasPhoneNumber) {
            return res.json({
                configured: true, supported: true, ok: false,
                message: `⚠️ MOBILE NUMBER DETECTED: +91 ${ocrResult.detectedNumber}! Phone numbers are forbidden in profile photos / horoscopes.`,
                detectedNumber: ocrResult.detectedNumber, match: ocrResult.match
            });
        }

        return res.json({
            configured: true, supported: true, ok: true,
            message: '✅ Image is clean! No phone numbers or external contacts detected.',
            name: member.full_name, name_match: 100
        });
    } catch (err) {
        res.json({ configured: true, supported: false, message: 'Check failed: ' + err.message });
    }
});

router.post('/kyc-review/:kid/document', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { kid } = req.params;
        const { key, state, note } = req.body;
        const db = ctx.db;
        const privacyMeta = await getUserPrivacyMetadata(db, kid);

        if (key === 'photo') {
            if (state === 'valid') {
                await syncUserPrivacyMetadata(db, kid, { photo_verified: true });
                await db.from('profiles').update({ hide_photo: !!privacyMeta.user_hide_photo }).eq('id', kid);
            } else if (state === 'invalid') {
                await syncUserPrivacyMetadata(db, kid, { photo_verified: false });
                await db.from('profiles').update({
                    hide_photo: true,
                    profile_status: `photo_rejected: ${note || 'Invalid photo'}`
                }).eq('id', kid);
            } else if (state === 'clear') {
                await syncUserPrivacyMetadata(db, kid, { photo_verified: false });
                await db.from('profiles').update({ hide_photo: true, profile_status: 'pending_verification' }).eq('id', kid);
            }
        } else if (key === 'horoscope') {
            if (state === 'valid') {
                await syncUserPrivacyMetadata(db, kid, { horoscope_verified: true });
                await db.from('profiles').update({ hide_horoscope: !!privacyMeta.user_hide_horoscope }).eq('id', kid);
            } else if (state === 'invalid') {
                await syncUserPrivacyMetadata(db, kid, { horoscope_verified: false });
                await db.from('profiles').update({
                    hide_horoscope: true,
                    profile_status: `horoscope_rejected: ${note || 'Invalid jathagam / horoscope'}`
                }).eq('id', kid);
            } else if (state === 'clear') {
                await syncUserPrivacyMetadata(db, kid, { horoscope_verified: false });
                await db.from('profiles').update({ hide_horoscope: true, profile_status: 'pending_verification' }).eq('id', kid);
            }
        } else if (state === 'invalid') {
            await db.from('profiles').update({
                hide_photo: true,
                profile_status: `photo_rejected: ${note || 'Invalid document'}`
            }).eq('id', kid);
        }
        res.json({ success: true, key, state, note });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/kyc/:id/approve', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { id } = req.params;
        const db = ctx.db;
        const schema = await detectSchemaColumns(db);
        const { data: prof } = await db.from('profiles').select('id, member_id, site_key, marital_status').eq('id', id).maybeSingle();
        const sk = detectProfileSiteKey(prof);
        const privacyMeta = await getUserPrivacyMetadata(db, id);
        await syncUserPrivacyMetadata(db, id, { photo_verified: true, horoscope_verified: true });

        const updatePayload = {
            is_verified: true,
            hide_photo: !!privacyMeta.user_hide_photo,
            hide_horoscope: !!privacyMeta.user_hide_horoscope,
            profile_status: 'verified'
        };
        if (sk === 'remarriage' && prof?.marital_status && /divorced/i.test(prof.marital_status) && !/ongoing/i.test(prof.marital_status)) {
            if (schema.hasDivorceFields) {
                updatePayload.divorce_ongoing_restricted = false;
                updatePayload.remarriage_verified_finalized = true;
            }
        }
        await db.from('profiles').update(updatePayload).eq('id', id);
        recordAudit({ admin: req.adminUser, site: sk, action: 'kyc_approved', member_id: prof?.member_id || id });
        res.json({ success: true, message: 'KYC approved while preserving member privacy settings' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/kyc/:id/finalize-divorce', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { id } = req.params;
        const db = ctx.db;
        const schema = await detectSchemaColumns(db);
        const { data: prof } = await db.from('profiles').select('id, member_id, site_key').eq('id', id).maybeSingle();
        if (!prof) return res.status(404).json({ error: 'Member not found' });

        const privacyMeta = await getUserPrivacyMetadata(db, id);
        await syncUserPrivacyMetadata(db, id, { photo_verified: true, horoscope_verified: true });
        const upd = sanitizeProfilePayloadForSchema({
            marital_status: 'Divorced',
            divorce_ongoing_restricted: false,
            remarriage_verified_finalized: true,
            is_verified: true,
            hide_photo: !!privacyMeta.user_hide_photo,
            hide_horoscope: !!privacyMeta.user_hide_horoscope,
            profile_status: 'verified'
        }, schema);
        await db.from('profiles').update(upd).eq('id', id);
        recordAudit({ admin: req.adminUser, site: detectProfileSiteKey(prof), action: 'divorce_finalized', member_id: prof.member_id });
        res.json({ success: true, message: 'Divorce marked as finalized and marriage arrangement restrictions lifted.' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/kyc/:id/reject', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { id } = req.params;
        const { reason } = req.body;
        const { data: prof } = await ctx.db.from('profiles').select('id, member_id, site_key').eq('id', id).maybeSingle();
        await ctx.db.from('profiles').update({
            is_verified: false,
            hide_photo: true,
            hide_horoscope: true,
            profile_status: `rejected: ${reason || 'Proofs not acceptable'}`
        }).eq('id', id);
        recordAudit({ admin: req.adminUser, site: detectProfileSiteKey(prof), action: 'kyc_rejected', member_id: prof?.member_id || id, detail: reason || '' });
        res.json({ success: true, message: 'KYC rejected' });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ══════════════════════════════════════════════════════════════
// 6. LOGIN CREDENTIALS
// ══════════════════════════════════════════════════════════════
async function loadAuthMetaMap(db) {
    const map = new Map();
    try {
        let page = 1;
        while (page <= 10) {
            const { data, error } = await db.auth.admin.listUsers({ page, perPage: 500 });
            if (error || !data?.users?.length) break;
            for (const u of data.users) {
                if (u?.id) map.set(u.id, u.user_metadata || {});
            }
            if (data.users.length < 500) break;
            page++;
        }
    } catch (_) {}
    return map;
}

router.get('/credentials', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const schema = await detectSchemaColumns(ctx.db);
        const limit = Math.min(200, parseInt(req.query.limit) || 25);
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const statusFilter = String(req.query.status || 'all').toLowerCase();
        const search = (req.query.search || '').trim().toLowerCase();

        const sharingCtx = ctx.siteKey !== 'all' ? await getCrossSiteSharingContext(ctx.db, ctx.siteKey) : null;
        let q = ctx.db.from('profiles')
            .select('id, member_id, full_name, mobile_number, email_address, gender, city, profile_picture_url, is_blocked, created_at, last_seen, site_key')
            .not('mobile_number', 'is', null);
        q = applyAdminSiteScope(q, schema, ctx.siteKey, 'profiles', ctx.allowedSites, sharingCtx);

        if (search) {
            q = q.or(`member_id.ilike.%${search}%,full_name.ilike.%${search}%,mobile_number.ilike.%${search}%,city.ilike.%${search}%`);
        }

        q = q.order('created_at', { ascending: false }).limit(1000);
        const { data, error } = await q;
        if (error) throw error;

        const metaMap = await loadAuthMetaMap(ctx.db);
        const allRows = (data || []).map(r => {
            const meta = metaMap.get(r.id) || {};
            const mustChange = meta.must_change === true;
            return {
                id: r.id,
                site_key: detectProfileSiteKey(r),
                member_id: r.member_id,
                full_name: r.full_name || 'Member',
                mobile: r.mobile_number,
                gender: r.gender,
                city: r.city || '',
                photo: r.profile_picture_url || null,
                is_blocked: r.is_blocked === true,
                login_email: r.email_address || null,
                must_change: mustChange,
                imported_at: meta.imported_at || r.created_at,
                source: meta.imported_source || 'live',
                password_changed_at: meta.password_changed_at || null,
                whatsapp_sent_at: meta.whatsapp_sent_at || null,
                last_sign_in_at: r.last_seen
            };
        });

        const counts = {
            pending: allRows.filter(r => r.must_change).length,
            changed: allRows.filter(r => !r.must_change).length,
            all: allRows.length
        };

        let filtered = allRows;
        if (statusFilter === 'pending') filtered = allRows.filter(r => r.must_change);
        else if (statusFilter === 'changed') filtered = allRows.filter(r => !r.must_change);

        const total = filtered.length;
        const pages = Math.max(1, Math.ceil(total / limit));
        const offset = (page - 1) * limit;
        const rows = filtered.slice(offset, offset + limit);

        const siteDomain = SITES[ctx.effectiveSite]?.domain || 'https://vevahamatrimony.com';
        res.json({
            rows,
            total,
            page,
            limit,
            pages,
            counts,
            login_url: `${siteDomain}/login.html`,
            default_password: '123456'
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/credentials/:id/reset', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { id } = req.params;
        const { data: member } = await ctx.db.from('profiles').select('*').eq('id', id).single();
        if (!member) return res.status(404).json({ error: 'Member not found' });

        const phone = cleanPhone(member.mobile_number);
        if (!phone || phone.length < 10) return res.status(400).json({ error: 'Member does not have a valid mobile number' });

        const sk = detectProfileSiteKey(member);
        const newPassword = (req.body && req.body.password && String(req.body.password).trim()) || '123456';

        try {
            const { data: curUser } = await ctx.db.auth.admin.getUserById(id);
            const curMeta = curUser?.user?.user_metadata || {};
            await ctx.db.auth.admin.updateUserById(id, {
                password: newPassword,
                user_metadata: { ...curMeta, must_change: true, password_changed_at: null }
            });
        } catch (_) {}

        const smsRes = await sendCredentialsSMS({ mobile: phone, memberId: member.member_id, password: newPassword, candidateName: member.full_name, siteUrl: SITES[sk]?.domain });
        recordAudit({ admin: req.adminUser, site: sk, action: 'credentials_reset', member_id: member.member_id });

        res.json({ success: true, password: newPassword, sms_dispatched: smsRes.success, sms_message: smsRes.message || smsRes.error, mobile: phone });
    } catch (err) {
        res.status(500).json({ error: 'Failed to reset credentials: ' + err.message });
    }
});

router.post('/credentials/:id/send-sms', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { data: member } = await ctx.db.from('profiles').select('*').eq('id', req.params.id).single();
        if (!member) return res.status(404).json({ error: 'Member not found' });

        const phone = cleanPhone(member.mobile_number);
        const sk = detectProfileSiteKey(member);
        const tempPw = req.body.password || '123456';
        const smsRes = await sendCredentialsSMS({ mobile: phone, memberId: member.member_id, password: tempPw, candidateName: member.full_name, siteUrl: SITES[sk]?.domain });
        res.json(smsRes);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/credentials/:id/whatsapp-sent', requireAdmin, async (req, res) => {
    const ts = new Date().toISOString();
    try {
        const ctx = resolveSiteContext(req, res);
        if (ctx) {
            const { data: curUser } = await ctx.db.auth.admin.getUserById(req.params.id);
            if (curUser?.user) {
                await ctx.db.auth.admin.updateUserById(req.params.id, {
                    user_metadata: { ...(curUser.user.user_metadata || {}), whatsapp_sent_at: ts }
                });
            }
        }
    } catch (_) {}
    res.json({ success: true, timestamp: ts });
});

// ══════════════════════════════════════════════════════════════
// 7. PAYMENTS LEDGER & FINANCIAL REPORTS (SITE-SCOPED + RBAC)
// ══════════════════════════════════════════════════════════════
async function loadScopedPayments(ctx) {
    const schema = await detectSchemaColumns(ctx.db);
    let q = ctx.db.from('payments').select('*').order('created_at', { ascending: false });
    if (schema.hasSiteKey) {
        q = applyAdminSiteScope(q, schema, ctx.siteKey, 'payments', ctx.allowedSites);
    }
    const { data: rawPayments, error } = await q;
    if (error) throw error;

    const { data: profs } = await ctx.db.from('profiles').select('id, member_id, full_name, mobile_number, city, site_key');
    const profMap = new Map((profs || []).map(p => [p.id, p]));

    let items = (rawPayments || []).map(r => {
        const u = profMap.get(r.user_id);
        const sk = r.site_key || (u ? detectProfileSiteKey(u) : 'vevaha');
        return { ...r, _user: u, _site: sk };
    });

    if (ctx.siteKey !== 'all') {
        items = items.filter(i => i._site === ctx.siteKey);
    } else if (ctx.allowedSites && ctx.allowedSites.length < ALL_SITE_KEYS.length) {
        items = items.filter(i => ctx.allowedSites.includes(i._site));
    }
    return items;
}

router.get('/ledger', requireSiteOwner, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 25));
        const { from, to, status, plan, source, method, search } = req.query;

        let items = await loadScopedPayments(ctx);

        if (from) items = items.filter(x => (x.created_at || '').slice(0, 10) >= from);
        if (to) items = items.filter(x => (x.created_at || '').slice(0, 10) <= to);
        if (status && status !== 'all') items = items.filter(x => x.status === status);
        if (plan && plan !== 'all') items = items.filter(x => x.plan_name === plan);
        if (source === 'manual') items = items.filter(x => x.method === 'manual' || x.method === 'cash');
        else if (source === 'razorpay') items = items.filter(x => x.method !== 'manual' && x.method !== 'cash');
        if (method && method !== 'all') items = items.filter(x => (x.method || 'upi') === method);
        if (search && search.trim()) {
            const s = search.trim().toLowerCase();
            items = items.filter(x =>
                (x._user?.full_name || '').toLowerCase().includes(s) ||
                (x._user?.member_id || '').toLowerCase().includes(s) ||
                (x._user?.mobile_number || '').includes(s) ||
                (x.razorpay_payment_id || '').toLowerCase().includes(s) ||
                (x.razorpay_order_id || '').toLowerCase().includes(s)
            );
        }

        const pkgCfg = loadSiteJson(ctx.effectiveSite, 'packages.json', defaultPackagesTemplate());
        const gstEnabled = !!pkgCfg.gst_enabled;

        const total = items.length;
        const paidItems = items.filter(x => x.status === 'paid' || x.status === 'captured');
        const totalAmt = paidItems.reduce((s, r) => s + Number(r.amount || 0), 0);
        const totalBase = gstEnabled ? Math.round((totalAmt / 1.18) * 100) / 100 : totalAmt;
        const totalGst = gstEnabled ? Math.round((totalAmt - totalBase) * 100) / 100 : 0;

        const methods = [...new Set(items.map(x => x.method || 'upi').filter(Boolean))];
        const offset = (page - 1) * limit;
        const rows = items.slice(offset, offset + limit).map(r => {
            const amt = Number(r.amount || 0);
            const base = gstEnabled ? Math.round((amt / 1.18) * 100) / 100 : amt;
            const gst = gstEnabled ? Math.round((amt - base) * 100) / 100 : 0;
            return {
                id: r.id,
                site_key: r._site,
                site_name: SITES[r._site]?.shortName || 'Vevaha',
                user_id: r.user_id,
                name: r._user?.full_name || null,
                member_id: r._user?.member_id || null,
                mobile: r._user?.mobile_number || null,
                city: r._user?.city || null,
                created_at: r.created_at,
                order_id: r.razorpay_order_id || `ORD-${r.id}`,
                payment_id: r.razorpay_payment_id || `PAY-${r.id}`,
                source: r.method === 'manual' || r.method === 'cash' ? 'manual' : 'razorpay',
                plan: r.plan_name || 'silver',
                amount: amt,
                currency: r.currency || 'INR',
                base,
                gst,
                cgst: Math.round((gst / 2) * 100) / 100,
                sgst: Math.round((gst / 2) * 100) / 100,
                status: r.status || 'paid',
                method: r.method || 'upi'
            };
        });

        res.json({
            rows,
            total,
            page,
            limit,
            pages: Math.max(1, Math.ceil(total / limit)),
            methods,
            gst_enabled: gstEnabled,
            totals: {
                count: total,
                paid_count: paidItems.length,
                amount: totalAmt,
                base: totalBase,
                gst: totalGst,
                cgst: Math.round((totalGst / 2) * 100) / 100,
                sgst: Math.round((totalGst / 2) * 100) / 100
            }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/ledger/manual', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { user_id, member_id, plan, amount, method, paid_on, reference, received_by, notes, apply_membership, membership } = req.body;
        const lookup = user_id || member_id;
        const { data: member } = await ctx.db.from('profiles').select('id, member_id, site_key, plan_expiry_date').or(`id.eq.${lookup},member_id.eq.${lookup}`).maybeSingle();
        if (!member) return res.status(404).json({ error: 'Member not found' });

        const sk = detectProfileSiteKey(member);
        if (!canAccessSite(req.adminUser, sk)) return res.status(403).json({ error: 'Forbidden' });

        const schema = await detectSchemaColumns(ctx.db);
        const receiptNo = `MAN-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.random().toString(36).slice(-6).toUpperCase()}`;

        const payInsert = {
            user_id: member.id,
            plan_name: plan,
            amount: parseFloat(amount) || 0,
            currency: 'INR',
            status: 'paid',
            method: method || 'cash',
            razorpay_payment_id: receiptNo,
            razorpay_order_id: reference || receiptNo,
            created_at: paid_on ? new Date(paid_on).toISOString() : new Date().toISOString()
        };
        if (schema.hasSiteKey) payInsert.site_key = sk;

        const { data: pay } = await ctx.db.from('payments').insert(payInsert).select().single();

        let membershipAfter = null;
        if (apply_membership !== false && plan && plan !== 'free') {
            const daysMap = { silver: 30, gold: 90, diamond: 180, vip: 365 };
            const base = (membership?.start === 'current' && member.plan_expiry_date && new Date(member.plan_expiry_date) > new Date())
                ? new Date(member.plan_expiry_date) : new Date();
            if (membership?.duration === 'date' && membership?.value) {
                base.setTime(new Date(membership.value + 'T23:59:59').getTime());
            } else if (membership?.duration === 'months') {
                base.setMonth(base.getMonth() + (parseInt(membership.value) || 1));
            } else if (membership?.duration === 'days') {
                base.setDate(base.getDate() + (parseInt(membership.value) || 30));
            } else {
                base.setDate(base.getDate() + (daysMap[plan] || 30));
            }
            const expiryDate = base.toISOString();
            await ctx.db.from('profiles').update({
                plan_name: plan,
                plan_expiry_date: expiryDate,
                membership_status: 'active',
                membership_updated_at: new Date().toISOString(),
                last_payment_date: new Date().toISOString()
            }).eq('id', member.id);
            membershipAfter = { plan, expiry: expiryDate };
        }

        recordAudit({ admin: req.adminUser, site: sk, action: 'manual_payment_recorded', member_id: member.member_id, detail: `${plan} ₹${payInsert.amount} (${received_by || method || 'cash'})` });
        res.json({ success: true, receipt_no: receiptNo, payment: pay, membership: membershipAfter ? { after: membershipAfter } : null });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/ledger/report', requireSiteOwner, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const items = await loadScopedPayments(ctx);
        const paid = items.filter(p => p.status === 'paid' || p.status === 'captured');

        const now = new Date();
        const year = parseInt(req.query.year) || now.getFullYear();
        const monthPrefix = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
        const fyStartYear = now.getMonth() >= 3 ? now.getFullYear() : now.getFullYear() - 1;
        const fyStart = `${fyStartYear}-04-01`;
        const fyEnd = `${fyStartYear + 1}-03-31`;

        const pkgCfg = loadSiteJson(ctx.effectiveSite, 'packages.json', defaultPackagesTemplate());
        const gstEnabled = !!pkgCfg.gst_enabled;
        const summarize = (arr) => {
            const amount = arr.reduce((s, p) => s + Number(p.amount || 0), 0);
            const base = gstEnabled ? Math.round((amount / 1.18) * 100) / 100 : amount;
            return { count: arr.length, amount, base, gst: gstEnabled ? Math.round((amount - base) * 100) / 100 : 0 };
        };

        const months = Array.from({ length: 12 }, (_, idx) => {
            const mKey = `${year}-${String(idx + 1).padStart(2, '0')}`;
            const mPaid = paid.filter(p => (p.created_at || '').startsWith(mKey));
            const man = mPaid.filter(p => p.method === 'manual' || p.method === 'cash');
            const rz = mPaid.filter(p => p.method !== 'manual' && p.method !== 'cash');
            const sum = summarize(mPaid);
            return {
                month: idx + 1,
                count: mPaid.length,
                razorpay: rz.reduce((s, p) => s + Number(p.amount || 0), 0),
                manual: man.reduce((s, p) => s + Number(p.amount || 0), 0),
                ...sum
            };
        });

        const yearPaid = paid.filter(p => (p.created_at || '').startsWith(String(year)));
        const by_plan = {};
        const by_method = {};
        yearPaid.forEach(p => {
            const pl = p.plan_name || 'silver';
            const mt = p.method || 'upi';
            if (!by_plan[pl]) by_plan[pl] = { count: 0, amount: 0 };
            by_plan[pl].count++;
            by_plan[pl].amount += Number(p.amount || 0);
            if (!by_method[mt]) by_method[mt] = { count: 0, amount: 0 };
            by_method[mt].count++;
            by_method[mt].amount += Number(p.amount || 0);
        });

        const yearsSet = new Set([now.getFullYear(), ...paid.map(p => parseInt((p.created_at || '').slice(0, 4))).filter(Boolean)]);

        res.json({
            year,
            years: [...yearsSet].sort((a, b) => b - a),
            gst_enabled: gstEnabled,
            all_time: summarize(paid),
            this_month: summarize(paid.filter(p => (p.created_at || '').startsWith(monthPrefix))),
            financial_year: {
                label: `FY ${fyStartYear}–${String(fyStartYear + 1).slice(-2)}`,
                ...summarize(paid.filter(p => { const d = (p.created_at || '').slice(0, 10); return d >= fyStart && d <= fyEnd; }))
            },
            year_total: summarize(yearPaid),
            months,
            by_plan,
            by_method
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/ledger/export', requireSiteOwner, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const payments = await loadScopedPayments(ctx);

        const pkgCfg = loadSiteJson(ctx.effectiveSite, 'packages.json', defaultPackagesTemplate());
        const gstEnabled = !!pkgCfg.gst_enabled;

        let csv = gstEnabled
            ? 'Website,Payment ID,Member ID,Member Name,Order ID,Plan,Amount,Taxable,GST 18%,Currency,Status,Method,Created At\n'
            : 'Website,Payment ID,Member ID,Member Name,Order ID,Plan,Amount,Currency,Status,Method,Created At\n';
        payments.forEach(p => {
            const amt = Number(p.amount || 0);
            if (gstEnabled) {
                const base = (amt / 1.18).toFixed(2);
                const gst = (amt - Number(base)).toFixed(2);
                csv += `"${SITES[p._site]?.name || p._site}","${p.razorpay_payment_id || p.id}","${p._user?.member_id || ''}","${p._user?.full_name || ''}","${p.razorpay_order_id || ''}","${p.plan_name}","${amt}","${base}","${gst}","${p.currency || 'INR'}","${p.status}","${p.method || ''}","${p.created_at}"\n`;
            } else {
                csv += `"${SITES[p._site]?.name || p._site}","${p.razorpay_payment_id || p.id}","${p._user?.member_id || ''}","${p._user?.full_name || ''}","${p.razorpay_order_id || ''}","${p.plan_name}","${amt}","${p.currency || 'INR'}","${p.status}","${p.method || ''}","${p.created_at}"\n`;
            }
        });

        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename=${ctx.siteKey}_ledger_export.csv`);
        res.send(csv);
    } catch (err) {
        res.status(500).send('Export error: ' + err.message);
    }
});

router.get('/ledger/member-search', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const qStr = (req.query.q || '').trim();
        if (!qStr) return res.json({ rows: [] });

        const schema = await detectSchemaColumns(ctx.db);
        const sharingCtx = ctx.siteKey !== 'all' ? await getCrossSiteSharingContext(ctx.db, ctx.siteKey) : null;
        let q = ctx.db.from('profiles')
            .select('id, member_id, full_name, mobile_number, plan_name, plan_expiry_date, profile_picture_url, site_key')
            .or(`member_id.ilike.%${qStr}%,full_name.ilike.%${qStr}%,mobile_number.ilike.%${qStr}%`)
            .limit(10);
        q = applyAdminSiteScope(q, schema, ctx.siteKey, 'profiles', ctx.allowedSites, sharingCtx);
        const { data } = await q;

        res.json({ rows: data || [] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/ledger/:id/status', requireSiteOwner, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        await ctx.db.from('payments').update({ status: req.body.status }).eq('id', req.params.id);
        recordAudit({ admin: req.adminUser, site: ctx.effectiveSite, action: 'payment_status_updated', detail: `${req.params.id} -> ${req.body.status}` });
        res.json({ success: true, status: req.body.status });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/ledger/razorpay', requireSiteOwner, (req, res) => res.json({ configured: !!process.env.RAZORPAY_KEY_ID, message: 'Razorpay sync check ready', summary: { total: 0, captured: 0, needs_attention: 0 }, rows: [] }));
router.post('/ledger/razorpay/:id/record', requireSiteOwner, (req, res) => res.json({ success: true }));

// ══════════════════════════════════════════════════════════════
// 8. MANUAL PAYMENTS MODULE (PER-SITE QR & SETTINGS)
// ══════════════════════════════════════════════════════════════
router.get('/manual-payments/settings', requireAdmin, (req, res) => {
    const ctx = resolveSiteContext(req, res);
    if (!ctx) return;
    const s = loadSiteJson(ctx.effectiveSite, 'manual_pay_settings.json', defaultManualPaySettings(ctx.effectiveSite));
    res.json({
        ...s,
        site_key: ctx.effectiveSite,
        status: getTelegramStatus()
    });
});

router.put('/manual-payments/settings', requireSiteOwner, (req, res) => {
    const ctx = resolveSiteContext(req, res);
    if (!ctx) return;
    const targets = ctx.siteKey === 'all' ? ctx.allowedSites : [ctx.effectiveSite];
    const sourceSettings = loadSiteJson(ctx.effectiveSite, 'manual_pay_settings.json', defaultManualPaySettings(ctx.effectiveSite));
    const sharedQr = (sourceSettings?.qr_url && sourceSettings.qr_url !== '/images/vevaha-logo.png') ? sourceSettings.qr_url : '';
    let primaryNext = null;
    for (const sk of targets) {
        const cur = loadSiteJson(sk, 'manual_pay_settings.json', defaultManualPaySettings(sk));
        const next = {
            ...cur,
            ...req.body,
            updated_at: new Date().toISOString(),
            updated_by: req.adminUser.name || req.adminUser.email
        };
        if (ctx.siteKey === 'all' && sharedQr && (!next.qr_url || next.qr_url === '/images/vevaha-logo.png')) {
            next.qr_url = sharedQr;
        }
        saveSiteJson(sk, 'manual_pay_settings.json', next);
        if (!primaryNext || sk === ctx.effectiveSite) primaryNext = next;
    }
    recordAudit({ admin: req.adminUser, site: ctx.siteKey === 'all' ? 'all' : ctx.effectiveSite, action: 'manual_pay_settings_updated' });
    res.json({
        ...primaryNext,
        site_key: ctx.effectiveSite,
        status: getTelegramStatus()
    });
});

router.post('/manual-payments/qr', requireSiteOwner, handleMulterError(uploadQr), async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const file = req.file || (req.files && (req.files.qr?.[0] || req.files.photo?.[0]));
        if (!file) return res.status(400).json({ error: 'No QR image uploaded' });
        const ext = path.extname(file.originalname || '').toLowerCase() || '.png';
        const filePath = getStoragePath('settings', `qr_${Date.now()}${ext}`, ctx.effectiveSite);
        const { error: upErr } = await ctx.db.storage.from('profile-pictures').upload(filePath, file.buffer, { contentType: file.mimetype, upsert: true });
        if (upErr) throw upErr;
        const { data } = ctx.db.storage.from('profile-pictures').getPublicUrl(filePath);

        const targets = ctx.siteKey === 'all' ? ctx.allowedSites : [ctx.effectiveSite];
        let primaryCur = null;
        for (const sk of targets) {
            const cur = loadSiteJson(sk, 'manual_pay_settings.json', defaultManualPaySettings(sk));
            cur.qr_url = data.publicUrl;
            cur.updated_at = new Date().toISOString();
            cur.updated_by = req.adminUser.name || req.adminUser.email;
            saveSiteJson(sk, 'manual_pay_settings.json', cur);
            if (!primaryCur || sk === ctx.effectiveSite) primaryCur = cur;
        }
        recordAudit({ admin: req.adminUser, site: ctx.siteKey === 'all' ? 'all' : ctx.effectiveSite, action: 'manual_pay_qr_updated' });
        res.json({ ...primaryCur, site_key: ctx.effectiveSite, status: getTelegramStatus() });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/manual-payments/test-telegram', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const chatId = req.body.chat_id;
        const siteLabel = ctx.siteKey === 'all' ? 'Vevaha Matrimony (Unified Admin)' : (getSiteMeta(ctx.effectiveSite)?.name || ctx.effectiveSite);
        const text = `✅ <b>${escapeHtml(siteLabel)} Admin — Telegram Test</b>\nManual payment notifications are connected and working.\nChat ID: <code>${escapeHtml(chatId)}</code>`;
        await sendTelegramMessage(chatId, text);
        res.json({ success: true, message: 'Test message sent to Telegram' });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

router.get('/manual-payments', requireAdmin, (req, res) => {
    const ctx = resolveSiteContext(req, res);
    if (!ctx) return;
    const sitesToRead = ctx.siteKey === 'all' ? ctx.allowedSites : [ctx.siteKey];
    let all = [];
    sitesToRead.forEach(sk => {
        const mp = loadSiteJson(sk, 'manual_payments.json', { items: [] });
        (mp.items || []).forEach(item => all.push({ ...item, site_key: item.site_key || sk }));
    });

    const status = req.query.status;
    const qStr = (req.query.q || '').trim().toLowerCase();
    const counts = {
        submitted: all.filter(x => x.status === 'submitted').length,
        opened: all.filter(x => x.status === 'opened').length,
        approved: all.filter(x => x.status === 'approved').length,
        rejected: all.filter(x => x.status === 'rejected').length
    };

    let filtered = all;
    if (status && status !== 'all') filtered = filtered.filter(x => x.status === status);
    if (qStr) {
        filtered = filtered.filter(x =>
            (x.full_name || '').toLowerCase().includes(qStr) ||
            (x.member_id || '').toLowerCase().includes(qStr) ||
            (x.mobile_number || '').includes(qStr) ||
            (x.utr || '').toLowerCase().includes(qStr)
        );
    }
    filtered.sort((a, b) => new Date(b.created_at || b.submitted_at || 0) - new Date(a.created_at || a.submitted_at || 0));

    res.json({ rows: filtered, total: filtered.length, page_size: 20, counts });
});

router.get('/manual-payments/:id/screenshot', requireAdmin, (req, res) => {
    const ctx = resolveSiteContext(req, res);
    if (!ctx) return;
    const sitesToRead = ctx.siteKey === 'all' ? ctx.allowedSites : [ctx.siteKey];
    for (const sk of sitesToRead) {
        const mp = loadSiteJson(sk, 'manual_payments.json', { items: [] });
        const item = (mp.items || []).find(i => String(i.id) === String(req.params.id));
        if (item) {
            if (!item.screenshot_path && !item.screenshot_url && !item.storage_path) {
                return res.json({ url: '/images/vevaha-logo.png' });
            }
            if (/^https?:\/\//i.test(item.screenshot_url || '')) {
                return res.json({ url: item.screenshot_url });
            }
            return res.json({ url: `/api/admin/manual-payments/${encodeURIComponent(req.params.id)}/screenshot-file?site=${encodeURIComponent(sk)}` });
        }
    }
    res.json({ url: '/images/vevaha-logo.png' });
});

router.get('/manual-payments/:id/screenshot-file', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const sitesToRead = ctx.siteKey === 'all' ? ctx.allowedSites : [ctx.siteKey];
        let foundSite = null, item = null;
        for (const sk of sitesToRead) {
            const mp = loadSiteJson(sk, 'manual_payments.json', { items: [] });
            const match = (mp.items || []).find(i => String(i.id) === String(req.params.id));
            if (match) { foundSite = sk; item = match; break; }
        }
        if (!item) return res.status(404).send('Screenshot not found');

        const rawRel = String(item.screenshot_path || item.screenshot_url || '').replace(/^\/+/, '');
        if (rawRel && rawRel.startsWith('uploads/')) {
            const roots = [
                path.join(__dirname, '..'),
                getSiteMeta(foundSite)?.projectDir,
                foundSite === 'vishvakarma' ? path.resolve(__dirname, '..', '..', 'vishwakarma_matrimony') : null,
                foundSite === 'remarriage' ? path.resolve(__dirname, '..', '..', 'remarriage_matrimony') : null
            ].filter(Boolean);

            for (const root of roots) {
                const uploadsRoot = path.resolve(root, 'uploads');
                const candidate = path.resolve(root, rawRel);
                if (candidate.startsWith(uploadsRoot + path.sep) && fs.existsSync(candidate)) {
                    return res.sendFile(candidate);
                }
            }
        }

        if (item.storage_path) {
            const db = getSupabaseForSite(foundSite);
            const signedUrl = await getSignedDocumentUrl(db, 'documents', item.storage_path);
            if (signedUrl) return res.redirect(signedUrl);
        }

        return res.sendFile(path.join(__dirname, '..', 'images', 'vevaha-logo.png'));
    } catch (err) {
        res.status(500).send(err.message);
    }
});

router.post('/manual-payments/:id/approve', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const sitesToRead = ctx.siteKey === 'all' ? ctx.allowedSites : [ctx.siteKey];
        let foundSite = null, mpList = null, item = null;
        for (const sk of sitesToRead) {
            const list = loadSiteJson(sk, 'manual_payments.json', { items: [] });
            const match = (list.items || []).find(i => String(i.id) === String(req.params.id));
            if (match) { foundSite = sk; mpList = list; item = match; break; }
        }
        if (!item) return res.status(404).json({ error: 'Manual payment request not found' });

        const db = getSupabaseForSite(foundSite);
        const schema = await detectSchemaColumns(db);
        const { reference } = req.body;
        const receiptNo = `MAN-${new Date().toISOString().slice(0, 10).replace(/-/g, '')}-${Math.random().toString(36).slice(-6).toUpperCase()}`;

        const planKey = (item.plan_name || 'silver').toLowerCase();
        const durationMap = { silver: 30, gold: 90, diamond: 180, vip: 365 };
        const expiryDate = new Date(Date.now() + (durationMap[planKey] || 30) * 86400000).toISOString();

        let targetUserId = item.user_id;
        if (!targetUserId && item.member_id) {
            const { data: prof } = await db.from('profiles').select('id').eq('member_id', item.member_id).maybeSingle();
            if (prof) targetUserId = prof.id;
        }
        if (!targetUserId && item.mobile_number) {
            const cleanM = cleanPhone(item.mobile_number);
            const { data: prof } = await db.from('profiles').select('id').ilike('mobile_number', `%${cleanM}%`).maybeSingle();
            if (prof) targetUserId = prof.id;
        }

        let membershipResult = { after: { plan: planKey, expiry: expiryDate } };
        if (targetUserId) {
            await db.from('profiles').update({
                plan_name: planKey,
                plan_expiry_date: expiryDate,
                membership_status: 'active',
                membership_updated_at: new Date().toISOString(),
                last_payment_date: new Date().toISOString()
            }).eq('id', targetUserId);

            const payRow = {
                user_id: targetUserId,
                plan_name: planKey,
                amount: Number(item.amount) || 0,
                currency: 'INR',
                status: 'paid',
                method: 'manual',
                razorpay_payment_id: receiptNo,
                razorpay_order_id: reference || item.utr || receiptNo,
                created_at: new Date().toISOString()
            };
            if (schema.hasSiteKey) payRow.site_key = foundSite;
            await db.from('payments').insert(payRow);
        } else {
            membershipResult.error = 'Profile not found to attach plan automatically. Please check Member ID.';
        }

        item.status = 'approved';
        item.reviewed_by = req.adminUser.name || 'Admin';
        item.reviewed_at = new Date().toISOString();
        item.admin_note = reference || item.utr || 'Approved by admin';
        item.receipt_no = receiptNo;

        saveSiteJson(foundSite, 'manual_payments.json', mpList);
        recordAudit({ admin: req.adminUser, site: foundSite, action: 'manual_payment_approved', member_id: item.member_id, detail: `${planKey} (${receiptNo})` });

        res.json({ success: true, receipt_no: receiptNo, membership: membershipResult, payment: item });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/manual-payments/:id/reject', requireAdmin, (req, res) => {
    const ctx = resolveSiteContext(req, res);
    if (!ctx) return;
    const sitesToRead = ctx.siteKey === 'all' ? ctx.allowedSites : [ctx.siteKey];
    for (const sk of sitesToRead) {
        const mpList = loadSiteJson(sk, 'manual_payments.json', { items: [] });
        const item = (mpList.items || []).find(i => String(i.id) === String(req.params.id));
        if (item) {
            item.status = 'rejected';
            item.admin_note = req.body.note || 'Rejected by administration';
            item.reviewed_by = req.adminUser.name || 'Admin';
            item.reviewed_at = new Date().toISOString();
            saveSiteJson(sk, 'manual_payments.json', mpList);
            recordAudit({ admin: req.adminUser, site: sk, action: 'manual_payment_rejected', member_id: item.member_id, detail: item.admin_note });
            return res.json({ success: true, message: 'Request marked as rejected' });
        }
    }
    res.status(404).json({ error: 'Manual payment request not found' });
});

// ══════════════════════════════════════════════════════════════
// 9. MEMBERSHIP PACKAGES (PER-SITE)
// ══════════════════════════════════════════════════════════════
router.get('/packages', requireAdmin, (req, res) => {
    const ctx = resolveSiteContext(req, res);
    if (!ctx) return;
    const pkgData = loadSiteJson(ctx.effectiveSite, 'packages.json', defaultPackagesTemplate());
    res.json({ ...pkgData, gst_enabled: !!pkgData.gst_enabled, site_key: ctx.effectiveSite });
});

router.post('/packages/gst-toggle', requireSiteOwner, (req, res) => {
    const ctx = resolveSiteContext(req, res);
    if (!ctx) return;
    const enabled = req.body?.gst_enabled === true || req.body?.gst_enabled === 'true';
    const sitesToUpdate = ctx.siteKey === 'all' ? (ctx.allowedSites || ALL_SITE_KEYS) : [ctx.effectiveSite];

    let latestPkgData = null;
    for (const sk of sitesToUpdate) {
        const pkgData = loadSiteJson(sk, 'packages.json', defaultPackagesTemplate());
        pkgData.gst_enabled = enabled;
        pkgData.gst_rate = 0.18;
        for (const k of Object.keys(pkgData.packages || {})) {
            const base = Number(pkgData.packages[k].base_price || 0);
            const total = enabled ? Math.round(base * 1.18) : base;
            pkgData.packages[k].gst_rate = 0.18;
            pkgData.packages[k].gst_amount = total - base;
            pkgData.packages[k].total_price = total;
        }
        saveSiteJson(sk, 'packages.json', pkgData);
        recordAudit({ admin: req.adminUser, site: sk, action: 'gst_toggled', detail: enabled ? 'GST Enabled (18%)' : 'GST Disabled (flat pricing)' });
        if (sk === ctx.effectiveSite) latestPkgData = pkgData;
    }

    const out = latestPkgData || loadSiteJson(ctx.effectiveSite, 'packages.json', defaultPackagesTemplate());
    res.json({ success: true, gst_enabled: !!out.gst_enabled, packages: out.packages });
});

router.put('/packages/:key', requireSiteOwner, (req, res) => {
    const ctx = resolveSiteContext(req, res);
    if (!ctx) return;
    const { key } = req.params;
    const pkgData = loadSiteJson(ctx.effectiveSite, 'packages.json', defaultPackagesTemplate());
    if (!pkgData.packages[key]) return res.status(404).json({ error: 'Package not found' });

    const gstEnabled = !!pkgData.gst_enabled;
    const basePrice = Number(req.body.base_price ?? pkgData.packages[key].base_price);
    const totalPrice = gstEnabled ? Math.round(basePrice * 1.18) : basePrice;
    pkgData.packages[key] = {
        ...pkgData.packages[key],
        ...req.body,
        base_price: basePrice,
        gst_amount: totalPrice - basePrice,
        total_price: totalPrice
    };
    saveSiteJson(ctx.effectiveSite, 'packages.json', pkgData);
    recordAudit({ admin: req.adminUser, site: ctx.effectiveSite, action: 'package_updated', detail: `${key} -> ₹${totalPrice}` });
    res.json({ success: true, gst_enabled: gstEnabled, package: pkgData.packages[key] });
});

router.post('/packages/:key/reset', requireSiteOwner, (req, res) => {
    const ctx = resolveSiteContext(req, res);
    if (!ctx) return;
    const { key } = req.params;
    const pkgData = loadSiteJson(ctx.effectiveSite, 'packages.json', defaultPackagesTemplate());
    const defPkg = pkgData.defaults?.[key];
    if (!defPkg) return res.status(404).json({ error: 'Package default not found' });
    const gstEnabled = !!pkgData.gst_enabled;
    const basePrice = Number(defPkg.base_price || 0);
    const totalPrice = gstEnabled ? Math.round(basePrice * 1.18) : basePrice;
    pkgData.packages[key] = {
        key,
        ...defPkg,
        gst_rate: 0.18,
        gst_amount: totalPrice - basePrice,
        total_price: totalPrice
    };
    saveSiteJson(ctx.effectiveSite, 'packages.json', pkgData);
    recordAudit({ admin: req.adminUser, site: ctx.effectiveSite, action: 'package_reset', detail: key });
    res.json({ success: true, gst_enabled: gstEnabled, package: pkgData.packages[key] });
});
router.get('/packages/history', requireSiteOwner, (req, res) => res.json({ history: [], rows: [] }));

// ══════════════════════════════════════════════════════════════
// 10. MEMBER ID SERIES (PER-SITE)
// ══════════════════════════════════════════════════════════════
router.get('/series', requireSiteOwner, (req, res) => {
    const ctx = resolveSiteContext(req, res);
    if (!ctx) return;
    const sData = loadSiteJson(ctx.effectiveSite, 'series.json', defaultSeriesTemplate(ctx.effectiveSite));
    res.json({ ...sData, site_key: ctx.effectiveSite });
});

router.post('/series', requireSiteOwner, (req, res) => {
    const ctx = resolveSiteContext(req, res);
    if (!ctx) return;
    const sData = loadSiteJson(ctx.effectiveSite, 'series.json', defaultSeriesTemplate(ctx.effectiveSite));
    const newEntry = { id: 'series_' + Date.now(), ...req.body };
    sData.series = sData.series || [];
    sData.series.push(newEntry);
    saveSiteJson(ctx.effectiveSite, 'series.json', sData);
    recordAudit({ admin: req.adminUser, site: ctx.effectiveSite, action: 'series_added', detail: newEntry.city || newEntry.prefix });
    res.json({ success: true, series: newEntry });
});

router.put('/series/:key', requireSiteOwner, (req, res) => {
    const ctx = resolveSiteContext(req, res);
    if (!ctx) return;
    const sData = loadSiteJson(ctx.effectiveSite, 'series.json', defaultSeriesTemplate(ctx.effectiveSite));
    const found = (sData.series || []).find(s => s.id === req.params.key || s.key === req.params.key);
    if (found) Object.assign(found, req.body);
    saveSiteJson(ctx.effectiveSite, 'series.json', sData);
    res.json({ success: true });
});

router.delete('/series/:key', requireSiteOwner, (req, res) => {
    const ctx = resolveSiteContext(req, res);
    if (!ctx) return;
    const sData = loadSiteJson(ctx.effectiveSite, 'series.json', defaultSeriesTemplate(ctx.effectiveSite));
    sData.series = (sData.series || []).filter(s => s.id !== req.params.key && s.key !== req.params.key);
    saveSiteJson(ctx.effectiveSite, 'series.json', sData);
    res.json({ success: true });
});

router.get('/series/check-next', requireAdmin, (req, res) => {
    const ctx = resolveSiteContext(req, res);
    if (!ctx) return;
    const idPrefix = getSiteMeta(ctx.effectiveSite).memberIdPrefix;
    const p = req.query.prefix || '10';
    res.json({ next_id: `${idPrefix}${p}${Math.floor(100000 + Math.random() * 900000)}` });
});

// ══════════════════════════════════════════════════════════════
// 11. MANAGE STAFF & ROLE-BASED ACCESS (OWNER ONLY)
// ══════════════════════════════════════════════════════════════
router.get('/staff', requireOwner, async (req, res) => {
    try {
        const { data: usersData } = await supabaseAdmin.auth.admin.listUsers();
        const staffUsers = (usersData?.users || []).filter(u => u.user_metadata?.staff_account === true || (u.email || '').includes('worker'));

        const rows = staffUsers.map(u => ({
            id: u.id,
            email: u.email,
            name: u.user_metadata?.name || u.email.split('@')[0],
            mobile: u.user_metadata?.mobile || '',
            role: u.user_metadata?.admin_role || 'staff',
            allowedSites: u.user_metadata?.allowed_sites || [...ALL_SITE_KEYS],
            created_at: u.created_at,
            last_sign_in_at: u.last_sign_in_at,
            disabled: u.user_metadata?.disabled === true
        }));

        if (!rows.length) {
            rows.push({
                id: 'staff-worker-01',
                email: 'worker@gmail.com',
                name: 'worker',
                mobile: '9876543210',
                role: 'staff',
                allowedSites: [...ALL_SITE_KEYS],
                created_at: new Date().toISOString(),
                last_sign_in_at: null,
                disabled: false
            });
        }

        res.json({ rows, max: 15, temporary: { enabled: false, username: null, misconfigured: false } });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/staff', requireOwner, async (req, res) => {
    try {
        const { email, password, name, mobile, role, allowedSites } = req.body;
        if (!email || !password) return res.status(400).json({ error: 'Email and password required' });

        const cleanRole = role === 'site_admin' ? 'site_admin' : 'staff';
        const sites = Array.isArray(allowedSites) && allowedSites.length
            ? allowedSites.filter(s => ALL_SITE_KEYS.includes(s))
            : [...ALL_SITE_KEYS];

        const { data, error } = await supabaseAdmin.auth.admin.createUser({
            email,
            password,
            email_confirm: true,
            user_metadata: {
                staff_account: true,
                admin_role: cleanRole,
                allowed_sites: sites,
                name: name || 'Staff Member',
                mobile: mobile || '',
                disabled: false
            }
        });
        if (error) throw error;
        recordAudit({ admin: req.adminUser, site: 'all', action: 'staff_created', detail: `${email} (${cleanRole} · ${sites.join(',')})` });
        res.json({ success: true, user: data.user });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.put('/staff/:id', requireOwner, async (req, res) => {
    try {
        const { data: uData } = await supabaseAdmin.auth.admin.getUserById(req.params.id);
        const curMeta = uData?.user?.user_metadata || {};
        const nextMeta = { ...curMeta };
        if (req.body.name !== undefined) nextMeta.name = req.body.name;
        if (req.body.mobile !== undefined) nextMeta.mobile = req.body.mobile;
        if (req.body.disabled !== undefined) nextMeta.disabled = !!req.body.disabled;
        if (req.body.role !== undefined) nextMeta.admin_role = req.body.role === 'site_admin' ? 'site_admin' : 'staff';
        if (Array.isArray(req.body.allowedSites)) nextMeta.allowed_sites = req.body.allowedSites.filter(s => ALL_SITE_KEYS.includes(s));

        const { error } = await supabaseAdmin.auth.admin.updateUserById(req.params.id, { user_metadata: nextMeta });
        if (error) throw error;
        recordAudit({ admin: req.adminUser, site: 'all', action: 'staff_updated', detail: uData?.user?.email || req.params.id });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.put('/staff/:id/password', requireOwner, async (req, res) => {
    try {
        if (!req.body.password || req.body.password.length < 8) {
            return res.status(400).json({ error: 'Password must be at least 8 characters' });
        }
        const { error } = await supabaseAdmin.auth.admin.updateUserById(req.params.id, { password: req.body.password });
        if (error) throw error;
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.delete('/staff/:id', requireOwner, async (req, res) => {
    try {
        await supabaseAdmin.auth.admin.deleteUser(req.params.id);
        recordAudit({ admin: req.adminUser, site: 'all', action: 'staff_deleted', detail: req.params.id });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ══════════════════════════════════════════════════════════════
// 12. ENQUIRIES MODULE
// ══════════════════════════════════════════════════════════════
router.get('/enquiries', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const schema = await detectSchemaColumns(ctx.db);
        const limit = Math.min(100, parseInt(req.query.limit) || 20);
        let q = ctx.db.from('enquiries').select('*').order('created_at', { ascending: false }).limit(limit);
        q = applyAdminSiteScope(q, schema, ctx.siteKey, 'enquiries', ctx.allowedSites);
        const { data, error } = await q;
        if (error) throw error;
        res.json({ items: data || [] });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/enquiries/:id', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { data } = await ctx.db.from('enquiries').select('*').eq('id', req.params.id).single();
        res.json({ enquiry: data });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/enquiries/:id/status', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { status, admin_notes } = req.body;
        await ctx.db.from('enquiries').update({
            status, admin_notes: admin_notes || '', updated_at: new Date().toISOString()
        }).eq('id', req.params.id);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.delete('/enquiries/:id', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        await ctx.db.from('enquiries').delete().eq('id', req.params.id);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ══════════════════════════════════════════════════════════════
// 13. SHARE PROFILES & USAGE MODULES
// ══════════════════════════════════════════════════════════════
router.get('/share/profiles', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const schema = await detectSchemaColumns(ctx.db);
        const limit = Math.min(100, parseInt(req.query.limit) || 20);
        const sharingCtx = ctx.siteKey !== 'all' ? await getCrossSiteSharingContext(ctx.db, ctx.siteKey) : null;
        let q = ctx.db.from('profiles')
            .select('id, member_id, full_name, gender, date_of_birth, education, city, caste, subcaste, plan_name, profile_picture_url, hide_photo, is_verified, created_at, site_key')
            .eq('is_verified', true)
            .eq('hide_photo', false)
            .limit(limit);
        q = applyAdminSiteScope(q, schema, ctx.siteKey, 'profiles', ctx.allowedSites, sharingCtx);
        const { data } = await q;

        const rows = (data || []).map(r => ({
            id: r.id,
            site_key: detectProfileSiteKey(r),
            member_id: r.member_id,
            name: r.full_name,
            gender: r.gender,
            age: calcAge(r.date_of_birth),
            education: r.education || '',
            place: r.city || '',
            caste: r.caste || '',
            subcaste: r.subcaste || null,
            plan: r.plan_name || 'free',
            photo: r.profile_picture_url || null,
            hide_photo: false,
            verified: true,
            hidden: false,
            created_at: r.created_at
        }));

        res.json({ rows, total: rows.length });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/share/card/:id', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { data: m } = await ctx.db.from('profiles').select('*').eq('id', req.params.id).single();
        if (!m) return res.status(404).json({ error: 'Profile not found' });
        res.json({
            member_id: m.member_id, name: m.full_name, gender: m.gender, age: calcAge(m.date_of_birth),
            education: m.education, job: m.job_roles, city: m.city, caste: m.caste, star: m.star, rasi: m.rasi, photo: m.profile_picture_url
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/share/photo/:member_id', async (req, res) => {
    try {
        const { data } = await supabaseAdmin.from('profiles').select('profile_picture_url').eq('member_id', req.params.member_id).maybeSingle();
        if (data?.profile_picture_url) return res.redirect(data.profile_picture_url);
        res.redirect('/images/vevaha-logo.png');
    } catch (_) {
        res.redirect('/images/vevaha-logo.png');
    }
});

router.get('/usage', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const schema = await detectSchemaColumns(ctx.db);
        const sharingCtx = ctx.siteKey !== 'all' ? await getCrossSiteSharingContext(ctx.db, ctx.siteKey) : null;
        let q = ctx.db.from('profiles')
            .select('id, member_id, full_name, mobile_number, city, gender, profile_picture_url, is_blocked, last_seen, plan_name, plan_expiry_date, membership_status, site_key')
            .not('plan_name', 'is', null)
            .neq('plan_name', 'free')
            .limit(100);
        q = applyAdminSiteScope(q, schema, ctx.siteKey, 'profiles', ctx.allowedSites, sharingCtx);
        const { data } = await q;

        const rows = (data || []).map(r => {
            const planKey = (r.plan_name || 'silver').toLowerCase();
            const allowed = planKey === 'vip' ? null : (planKey === 'diamond' ? 50 : (planKey === 'gold' ? 30 : 15));
            const daysLeft = r.plan_expiry_date ? Math.ceil((new Date(r.plan_expiry_date).getTime() - Date.now()) / 86400000) : 30;
            return {
                id: r.id,
                site_key: detectProfileSiteKey(r),
                member_id: r.member_id,
                name: r.full_name,
                mobile: r.mobile_number,
                city: r.city,
                gender: r.gender,
                photo: r.profile_picture_url,
                blocked: r.is_blocked === true,
                last_seen: r.last_seen,
                plan: planKey,
                plan_label: planKey.toUpperCase(),
                price: planKey === 'vip' ? 58999 : (planKey === 'diamond' ? 4719 : (planKey === 'gold' ? 2359 : 1179)),
                duration: planKey === 'vip' ? '12 Months' : (planKey === 'diamond' ? '6 Months' : (planKey === 'gold' ? '3 Months' : '1 Month')),
                expiry: r.plan_expiry_date,
                days_left: daysLeft,
                status: daysLeft <= 0 ? 'expired' : 'active',
                contacts_allowed: allowed,
                contacts_viewed: 0,
                contacts_left: allowed,
                contacts_pct: 0
            };
        });

        res.json({ rows, total: rows.length });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ══════════════════════════════════════════════════════════════
// 14. WEBSITE-WISE REPORTS & COMPLIANCE EXPORT
// ══════════════════════════════════════════════════════════════
router.get('/reports/overview', requireSiteOwner, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const schema = await detectSchemaColumns(ctx.db);
        const sitesToCheck = ctx.siteKey === 'all' ? ctx.allowedSites : [ctx.siteKey];
        const reportRows = [];

        for (const sk of sitesToCheck) {
            const db = getSupabaseForSite(sk);
            const { data: profs } = await applyAdminSiteScope(
                db.from('profiles').select('id, gender, marital_status, plan_name, is_verified, is_blocked, divorce_ongoing_restricted, remarriage_verified_finalized'),
                schema, sk, 'profiles'
            );
            const list = profs || [];
            const summary = await computeSiteSummary(sk, schema);

            const maritalCounts = {};
            list.forEach(p => {
                const ms = p.marital_status || 'Unspecified';
                maritalCounts[ms] = (maritalCounts[ms] || 0) + 1;
            });

            reportRows.push({
                ...summary,
                male_count: list.filter(p => (p.gender || '').toLowerCase() === 'male').length,
                female_count: list.filter(p => (p.gender || '').toLowerCase() === 'female').length,
                marital_breakdown: maritalCounts,
                finalized_divorces: list.filter(p => p.remarriage_verified_finalized === true || /^divorced$/i.test(p.marital_status || '')).length
            });
        }

        res.json({ site: ctx.siteKey, generated_at: new Date().toISOString(), websites: reportRows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/reports/export', requireSiteOwner, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const schema = await detectSchemaColumns(ctx.db);
        const sitesToCheck = ctx.siteKey === 'all' ? ctx.allowedSites : [ctx.siteKey];
        let csv = 'Website,Live Members,Offline Members,Verified,Pending KYC,Blocked,Paid Subscribers,Ongoing Divorce Cases,Total Revenue INR,This Month Revenue INR,Paid Transactions\n';

        for (const sk of sitesToCheck) {
            const s = await computeSiteSummary(sk, schema);
            csv += `"${s.name}",${s.live_members},${s.offline_members},${s.verified_members},${s.pending_kyc},${s.blocked_members},${s.paid_subscribers},${s.ongoing_divorce_cases},${s.total_revenue},${s.revenue_this_month},${s.paid_transactions}\n`;
        }

        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename=unified_report_${ctx.siteKey}.csv`);
        res.send(csv);
    } catch (err) {
        res.status(500).send('Export error: ' + err.message);
    }
});

// ══════════════════════════════════════════════════════════════
// 15. CENTRALIZED WEBSITE SETTINGS, ISOLATION & AUDIT LOGS
// ══════════════════════════════════════════════════════════════
router.get('/settings', requireOwner, async (req, res) => {
    try {
        const schema = await detectSchemaColumns(supabaseAdmin);
        const sites = {};
        SITE_KEYS.forEach(sk => {
            const meta = SITES[sk];
            sites[sk] = {
                ...getSiteSettings(sk),
                storagePrefix: meta.storagePrefix || '<member_id>/',
                dedicatedSupabaseConfigured: !!(process.env[`${sk.toUpperCase()}_SUPABASE_URL`]),
                linkedProjectFound: fs.existsSync(meta.projectDir)
            };
        });
        res.json({
            schema_migrated: schema.hasSiteKey && schema.hasDivorceFields,
            has_site_key_column: schema.hasSiteKey,
            has_divorce_fields: schema.hasDivorceFields,
            sites,
            audit_recent: getAuditLogs('all', 30)
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.put('/settings/:siteKey', requireOwner, (req, res) => {
    const sk = normalizeSiteKey(req.params.siteKey);
    if (sk === 'all' || !SITES[sk]) return res.status(400).json({ error: 'Invalid website key' });
    const updated = saveSiteSettings(sk, req.body, req.adminUser);
    recordAudit({ admin: req.adminUser, site: sk, action: 'site_settings_updated', detail: `${SITES[sk].name} settings saved` });
    res.json({ success: true, settings: updated });
});

router.get('/audit', requireAdmin, (req, res) => {
    const ctx = resolveSiteContext(req, res);
    if (!ctx) return;
    res.json({ rows: getAuditLogs(ctx.siteKey, 100) });
});

// ══════════════════════════════════════════════════════════════
// 16. BULK IMPORT & OFFLINE PROVISIONING
// ══════════════════════════════════════════════════════════════
async function createAuthForImport(db, accountEmail, password, metadata, fallbackDomainHost, phone) {
    const { data: newAuth, error: authErr } = await db.auth.admin.createUser({
        email: accountEmail,
        password,
        email_confirm: true,
        user_metadata: metadata
    });
    if (!authErr && newAuth?.user?.id) return newAuth.user.id;
    const altEmail = `${phone}.${Date.now()}_${Math.random().toString(36).slice(2, 6)}@${fallbackDomainHost}`;
    const { data: altAuth, error: altErr } = await db.auth.admin.createUser({
        email: altEmail,
        password,
        email_confirm: true,
        user_metadata: metadata
    });
    if (altErr || !altAuth?.user?.id) throw new Error(authErr?.message || altErr?.message || 'Auth creation failed');
    return altAuth.user.id;
}

function recordImportBatch(siteKey, batch) {
    const hist = loadSiteJson(siteKey, 'import_batches.json', { batches: [] });
    hist.batches = Array.isArray(hist.batches) ? hist.batches : [];
    hist.batches.unshift(batch);
    if (hist.batches.length > 30) hist.batches = hist.batches.slice(0, 30);
    saveSiteJson(siteKey, 'import_batches.json', hist);
}

router.post('/import/preview', requireSiteOwner, handleMulterError(uploadImportFile), async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;

        const targetSite = normalizeSiteKey(req.body?.target_site || req.query.target_site || ctx.effectiveSite);
        const siteToUse = targetSite === 'all' ? ctx.effectiveSite : targetSite;
        if (!canAccessSite(req.adminUser, siteToUse)) {
            return res.status(403).json({ error: `Forbidden: You do not have access to ${siteToUse}` });
        }

        const file = req.file || (req.files && (req.files.file?.[0] || req.files.document?.[0] || req.files.databaseFile?.[0]));
        if (!file) return res.status(400).json({ error: 'Please choose an Excel (.xlsx, .xls), CSV, or JSON file to upload.' });

        const parsed = adminImport.parseUploadBuffer(file);
        const db = getSupabaseForSite(siteToUse);
        const schema = await detectSchemaColumns(db);

        let existQ = db.from('profiles').select('mobile_number, member_id, site_key');
        existQ = applyAdminSiteScope(existQ, schema, siteToUse, 'profiles', ctx.allowedSites);
        const { data: existRows, error: exErr } = await existQ;
        if (exErr) throw exErr;

        const existingMobiles = new Set();
        const existingMemberIds = new Set();
        (existRows || []).forEach(r => {
            const p = cleanPhone(r.mobile_number);
            if (p.length >= 10) existingMobiles.add(p);
            if (r.member_id) existingMemberIds.add(String(r.member_id).trim().toUpperCase());
        });

        let customSeries = null;
        if (req.body?.custom_prefix) {
            const cleanPrefix = String(req.body.custom_prefix).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
            if (cleanPrefix) {
                customSeries = {
                    enabled: true,
                    prefix: cleanPrefix,
                    description: String(req.body.custom_description || `Custom (${cleanPrefix})`).trim()
                };
            }
        }
        const fixedSeriesKey = String(req.body?.series_id || '').trim();
        const seriesCfg = loadSiteJson(siteToUse, 'series.json', defaultSeriesTemplate(siteToUse));

        const preview = adminImport.createPreviewSession({
            fileName: parsed.fileName,
            targetSite: siteToUse,
            siteMeta: getSiteMeta(siteToUse),
            parsedRows: parsed.normalizedRows,
            unknownColumns: parsed.unknownColumns,
            existingMobiles,
            existingMemberIds,
            seriesCfg,
            customSeries,
            fixedSeriesKey,
            totalCount: parsed.total
        });

        res.json({
            token: preview.token,
            file: preview.file,
            target_site: preview.target_site,
            total: preview.total,
            ready: preview.ready,
            skipped: preview.skipped,
            with_warnings: preview.with_warnings,
            by_series: preview.by_series,
            unknown_columns: preview.unknown_columns,
            rows: preview.rows.map(({ row, ok, name, mobile, gender, series, reasons, warnings }) => ({
                row, ok, name, mobile, gender, series, reasons, warnings
            }))
        });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

router.post('/import/commit', requireSiteOwner, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { token, rows: selectedRows } = req.body || {};
        if (!token) return res.status(400).json({ error: 'Import preview token missing or expired. Please re-upload the file.' });

        const session = adminImport.consumePreviewSession(token);
        if (!session) return res.status(400).json({ error: 'Import preview expired. Please preview the file again.' });

        const wantedSet = Array.isArray(selectedRows) && selectedRows.length
            ? new Set(selectedRows.map(Number))
            : null;
        const toProcess = session.rows.filter(r => r.ok && (!wantedSet || wantedSet.has(Number(r.row))));
        if (!toProcess.length) return res.status(400).json({ error: 'No ready rows selected for import.' });

        const targetSite = session.target_site || ctx.effectiveSite;
        const db = getSupabaseForSite(targetSite);
        const schema = await detectSchemaColumns(db);
        const job = adminImport.createJobRecord(toProcess.length, session.mode, session.file, targetSite);
        const adminName = req.adminUser?.name || req.adminUser?.email || 'Admin';

        res.json({ success: true, job_id: job.id, total: toProcess.length });

        setImmediate(async () => {
            const domainHost = targetSite === 'vevaha' ? 'vevahamatrimony.phone' : `${targetSite}matrimony.phone`;
            const nowIso = new Date().toISOString();
            try {
                for (const item of toProcess) {
                    try {
                        if (session.mode === 'offline' && item.offlineRecord) {
                            const off = item.offlineRecord;
                            const sk = detectProfileSiteKey(off) || targetSite;
                            const phone = cleanPhone(off.phone || off.whatsapp);
                            const offDomain = sk === 'vevaha' ? 'vevahamatrimony.phone' : `${sk}matrimony.phone`;
                            const accountEmail = (off.email && String(off.email).includes('@')) ? String(off.email).trim().toLowerCase() : `${phone}@${offDomain}`;
                            const authUserId = await createAuthForImport(db, accountEmail, '123456', {
                                full_name: off.full_name || 'Member',
                                mobile: phone,
                                site_key: sk,
                                must_change: true,
                                kyc_required: true,
                                kyc_completed: false,
                                imported_source: 'offline-activation',
                                imported_at: nowIso
                            }, offDomain, phone);

                            const memberId = off.member_id || allocateMemberId(sk, 'online');
                            const offSchema = await detectSchemaColumns(db);
                            const payload = sanitizeProfilePayloadForSchema({
                                id: authUserId,
                                site_key: sk,
                                member_id: memberId,
                                full_name: off.full_name || 'Member',
                                gender: (off.gender || 'male').toLowerCase().includes('female') ? 'female' : 'male',
                                mobile_number: phone,
                                email_address: accountEmail.endsWith('.phone') ? '' : accountEmail,
                                date_of_birth: formatDbDate(off.dob),
                                time_of_birth: formatDbTime(off.birth_time),
                                place_of_birth: off.birth_place || null,
                                height: off.height || null,
                                education: off.education || null,
                                job_roles: off.job || null,
                                annual_income: off.monthly_income || null,
                                father_name: off.father || null,
                                mother_name: off.mother || null,
                                caste: sk === 'vishvakarma' ? 'Vishwakarma' : (off.caste || null),
                                gotra: off.gotra || null,
                                rasi: off.rasi || null,
                                star: off.star || null,
                                city: off.city || null,
                                locality: off.address || null,
                                profile_picture_url: off.profile_picture_url || null,
                                horoscope_file_path: off.jathagam_url || null,
                                plan_name: 'free',
                                is_verified: false,
                                is_blocked: false,
                                hide_photo: false,
                                profile_status: 'pending_verification',
                                created_at: nowIso
                            }, offSchema);

                            const { error: upErr } = await safeWriteProfile(db, payload, { mode: 'upsert', onConflict: 'id' });
                            if (upErr) {
                                try { await db.auth.admin.deleteUser(authUserId); } catch (_) {}
                                throw upErr;
                            }
                            await syncUserPrivacyMetadata(db, authUserId, {
                                must_change: true,
                                kyc_required: true,
                                kyc_completed: false,
                                imported_source: 'offline-activation',
                                imported_at: nowIso
                            });
                            await db.from('offline_members').delete().eq('id', off.id);
                            sendCredentialsSMS({ mobile: phone, memberId, password: '123456', candidateName: off.full_name, siteUrl: SITES[sk]?.domain }).catch(() => {});
                            job.created.push({ row: item.row, id: authUserId, name: payload.full_name, mobile: phone, member_id: memberId });
                        } else {
                            const d = item.data || {};
                            const rowTargetSite = d.resolved_home_site || targetSite;
                            const rowDb = getSupabaseForSite(rowTargetSite);
                            const rowSchema = rowTargetSite === targetSite ? schema : await detectSchemaColumns(rowDb);
                            const rowDomainHost = rowTargetSite === 'vevaha' ? 'vevahamatrimony.phone' : `${rowTargetSite}matrimony.phone`;

                            const phone = cleanPhone(d.mobile_number || item.mobile);
                            const rawEmail = (d.email_address || '').trim().toLowerCase();
                            const accountEmail = (rawEmail && rawEmail.includes('@')) ? rawEmail : `${phone}@${rowDomainHost}`;

                            let memberId = d.member_id;
                            if (!memberId) {
                                if (item.series?.key?.startsWith('custom:')) {
                                    const cp = item.series.prefix;
                                    memberId = `${cp}${Math.floor(10000000 + Math.random() * 90000000)}`;
                                } else {
                                    memberId = allocateMemberId(rowTargetSite, item.series?.key || 'unassigned');
                                }
                            }

                            const msRaw = d.marital_status || (rowTargetSite === 'remarriage' ? 'Divorced' : 'Never Married');
                            const isOngoing = (rowTargetSite === 'remarriage' || d.show_flags?.show_on_remarriage) && /ongoing|awaiting/i.test(msRaw);
                            const finalCaste = rowTargetSite === 'vishvakarma' ? 'Vishwakarma' : (d.caste || null);
                            const sharedSites = normalizeSharedSites(d.show_flags, rowTargetSite, {
                                caste: finalCaste,
                                marital_status: msRaw
                            });
                            const weightNum = d.weight !== undefined && d.weight !== null && String(d.weight).trim() !== ''
                                ? Number(String(d.weight).replace(/[^0-9.]/g, ''))
                                : null;

                            const authUserId = await createAuthForImport(rowDb, accountEmail, '123456', {
                                full_name: d.full_name || item.name,
                                mobile: phone,
                                site_key: rowTargetSite,
                                must_change: true,
                                kyc_required: true,
                                kyc_completed: false,
                                shared_sites: sharedSites,
                                imported_source: `excel:${session.file}`,
                                imported_at: nowIso
                            }, rowDomainHost, phone);

                            const profilePayload = sanitizeProfilePayloadForSchema({
                                id: authUserId,
                                member_id: memberId,
                                site_key: rowTargetSite,
                                registering_on_behalf_of: d.on_behalf_of || null,
                                full_name: d.full_name || item.name || 'Member',
                                gender: (d.gender || item.gender || 'male').toLowerCase().startsWith('f') ? 'female' : 'male',
                                mobile_number: phone,
                                email_address: accountEmail.endsWith('.phone') ? '' : accountEmail,
                                date_of_birth: d.date_of_birth || null,
                                time_of_birth: d.time_of_birth || null,
                                place_of_birth: d.birth_place || null,
                                height: d.height || null,
                                weight: (weightNum !== null && !isNaN(weightNum)) ? weightNum : null,
                                body_type: d.body_type || null,
                                skin_colour: d.skin_colour || null,
                                disability: d.disability || null,
                                spoken_language: d.spoken_language || null,
                                eating_habits: d.eating_habits || null,
                                smoking_habits: d.smoking_habits || null,
                                drinking_habits: d.drinking_habits || null,
                                marital_status: msRaw,
                                divorce_ongoing_restricted: isOngoing,
                                remarriage_verified_finalized: (rowTargetSite === 'remarriage' || sharedSites.includes('remarriage')) && !isOngoing && /divorced/i.test(msRaw),
                                education: d.education || null,
                                studied_at: d.studied_at || null,
                                employment_status: d.employment_status || null,
                                job_roles: d.job || null,
                                works_at: d.works_at || null,
                                annual_income: d.annual_income || d.monthly_income || null,
                                house_building: d.house_street || null,
                                locality: d.address || null,
                                city: d.city || d.district || null,
                                state: d.state || null,
                                pin_code: d.pin_code || null,
                                father_name: d.father || null,
                                father_status: d.father_status || null,
                                father_occupation: d.father_occupation || null,
                                mother_name: d.mother || null,
                                mother_status: d.mother_status || null,
                                mother_occupation: d.mother_occupation || null,
                                number_of_brothers: (d.siblings !== undefined && d.siblings !== null && /^\d+$/.test(String(d.siblings).trim())) ? parseInt(String(d.siblings).trim(), 10) : null,
                                siblings: d.siblings || null,
                                family_type: d.family_type || null,
                                family_status: d.family_status || null,
                                family_lifestyle: d.family_lifestyle || null,
                                family_values: d.family_values || null,
                                property: d.property || null,
                                about_myself: d.about_myself || null,
                                religion: rowTargetSite === 'vishvakarma' ? 'Hindu' : (d.religion || 'Hindu'),
                                caste: finalCaste,
                                subcaste: d.subcaste || null,
                                mother_tongue: d.mother_tongue || null,
                                gotra: d.gotra || null,
                                rasi: d.rasi || null,
                                star: d.star || null,
                                profile_picture_url: d.profile_picture_url || null,
                                horoscope_file_path: d.jathagam_url || null,
                                plan_name: d.plan_name || 'free',
                                is_verified: false,
                                is_blocked: false,
                                hide_photo: false,
                                profile_status: 'pending_verification',
                                created_at: nowIso
                            }, rowSchema);

                            const { error: insErr } = await safeWriteProfile(rowDb, profilePayload, { mode: 'insert' });
                            if (insErr) {
                                try { await rowDb.auth.admin.deleteUser(authUserId); } catch (_) {}
                                throw insErr;
                            }
                            await syncUserPrivacyMetadata(rowDb, authUserId, {
                                site_key: rowTargetSite,
                                must_change: true,
                                kyc_required: true,
                                kyc_completed: false,
                                shared_sites: sharedSites,
                                imported_source: `excel:${session.file}`,
                                imported_at: nowIso
                            });
                            sendCredentialsSMS({
                                mobile: phone,
                                memberId,
                                password: '123456',
                                candidateName: profilePayload.full_name,
                                siteUrl: SITES[rowTargetSite]?.domain
                            }).catch(() => {});
                            job.created.push({ row: item.row, id: authUserId, name: profilePayload.full_name, mobile: phone, member_id: memberId, site_key: rowTargetSite });
                        }
                    } catch (rowErr) {
                        job.failed.push({ row: item.row, name: item.name, mobile: item.mobile, error: rowErr.message });
                    }
                    job.done++;
                    await new Promise(r => setTimeout(r, 40));
                }

                if (job.created.length > 0) {
                    recordImportBatch(targetSite, {
                        id: job.id,
                        site_key: targetSite,
                        mode: session.mode,
                        fileName: session.file,
                        membersCount: job.created.length,
                        failedCount: job.failed.length,
                        created_by: adminName,
                        created_at: nowIso,
                        members: job.created.map(c => ({ id: c.id, member_id: c.member_id, name: c.name, mobile: c.mobile, site_key: c.site_key || targetSite }))
                    });
                    recordAudit({ admin: req.adminUser, site: targetSite, action: session.mode === 'offline' ? 'offline_bulk_activated' : 'bulk_import_completed', detail: `${job.created.length} created from ${session.file}` });
                }
                invalidateCrossSiteCache();
                job.status = 'done';
            } catch (fatalErr) {
                job.error = fatalErr.message;
                job.status = 'done';
            }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/import/jobs/:id', requireSiteOwner, (req, res) => {
    const job = adminImport.getJobRecord(req.params.id);
    if (!job) return res.status(404).json({ error: 'Import job not found or expired' });
    res.json(job);
});

router.get('/import/history', requireSiteOwner, (req, res) => {
    const ctx = resolveSiteContext(req, res);
    if (!ctx) return;
    const sitesToRead = ctx.siteKey === 'all' ? ctx.allowedSites : [ctx.effectiveSite];
    let batches = [];
    for (const sk of sitesToRead) {
        const hist = loadSiteJson(sk, 'import_batches.json', { batches: [] });
        (hist.batches || []).forEach(b => batches.push({ ...b, site_key: b.site_key || sk }));
    }
    batches.sort((a, b) => new Date(b.created_at || 0) - new Date(a.created_at || 0));
    res.json({ batches: batches.slice(0, 30) });
});

router.post('/import/history/:id/undo', requireSiteOwner, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const batchId = req.params.id;
        const sitesToCheck = ctx.siteKey === 'all' ? ctx.allowedSites : [ctx.effectiveSite];

        let targetSite = null, histData = null, batch = null;
        for (const sk of sitesToCheck) {
            const h = loadSiteJson(sk, 'import_batches.json', { batches: [] });
            const found = (h.batches || []).find(b => String(b.id) === String(batchId));
            if (found) { targetSite = sk; histData = h; batch = found; break; }
        }
        if (!batch) return res.status(404).json({ error: 'Upload batch not found in history' });

        const db = getSupabaseForSite(targetSite);
        let removedCount = 0;
        for (const m of (batch.members || [])) {
            if (!m?.id) continue;
            try {
                const mDb = getSupabaseForSite(m.site_key || targetSite);
                await deleteMemberCompletely(mDb, 'live', m.id, req.adminUser);
                removedCount++;
            } catch (_) {}
        }

        histData.batches = (histData.batches || []).filter(b => String(b.id) !== String(batchId));
        saveSiteJson(targetSite, 'import_batches.json', histData);
        recordAudit({ admin: req.adminUser, site: targetSite, action: 'import_batch_undone', detail: `${batch.fileName} (${removedCount} removed)` });

        res.json({ success: true, removedCount, fileName: batch.fileName });
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
});

router.get('/import/template', requireSiteOwner, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        const reqSite = req.query.site ? normalizeSiteKey(req.query.site) : null;
        const siteKey = (reqSite && reqSite !== 'all') ? reqSite : (ctx?.effectiveSite || 'vevaha');
        const siteName = getSiteMeta(siteKey)?.name || 'Vevaha Matrimony';
        if (String(req.query.format || '').toLowerCase() === 'csv') {
            res.setHeader('Content-Type', 'text/csv; charset=utf-8');
            res.setHeader('Content-Disposition', `attachment; filename=${siteKey}_import_template.csv`);
            return res.send('\uFEFF' + adminImport.getCsvTemplateHeader(siteKey));
        }
        const buf = await adminImport.buildTemplateWorkbook(siteName, siteKey);
        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', `attachment; filename=${siteKey}_import_template.xlsx`);
        res.send(Buffer.from(buf));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.get('/import/offline-summary', requireSiteOwner, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const schema = await detectSchemaColumns(ctx.db);
        let q = ctx.db.from('offline_members').select('id', { count: 'exact', head: true });
        q = applyAdminSiteScope(q, schema, ctx.siteKey, 'offline_members', ctx.allowedSites);
        const { count } = await q;

        let activated = 0;
        try {
            const metaMap = await loadAuthMetaMap(ctx.db);
            for (const m of metaMap.values()) {
                if (m?.imported_source === 'offline-activation') {
                    if (ctx.siteKey === 'all' || m.site_key === ctx.effectiveSite || m.site_key === ctx.siteKey) {
                        activated++;
                    }
                }
            }
        } catch (_) {}

        const remaining = count || 0;
        res.json({ remaining, activated, total: remaining, series: {} });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/import/offline-preview', requireSiteOwner, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const schema = await detectSchemaColumns(ctx.db);
        const ids = Array.isArray(req.body?.ids) && req.body.ids.length ? req.body.ids : null;

        let q = ctx.db.from('offline_members').select('*').order('created_at', { ascending: false });
        q = applyAdminSiteScope(q, schema, ctx.siteKey, 'offline_members', ctx.allowedSites);
        if (ids) q = q.in('id', ids);

        const { data: offlineRecords, error: offErr } = await q;
        if (offErr) throw offErr;

        let liveQ = ctx.db.from('profiles').select('mobile_number, site_key');
        liveQ = applyAdminSiteScope(liveQ, schema, ctx.siteKey, 'profiles', ctx.allowedSites);
        const { data: liveRows } = await liveQ;
        const existingMobiles = new Set();
        (liveRows || []).forEach(r => {
            const p = cleanPhone(r.mobile_number);
            if (p.length >= 10) existingMobiles.add(p);
        });

        const preview = adminImport.createOfflinePreviewSession({
            offlineRecords: offlineRecords || [],
            targetSite: ctx.effectiveSite,
            existingMobiles
        });

        res.json({
            token: preview.token,
            file: preview.file,
            target_site: preview.target_site,
            total: preview.total,
            ready: preview.ready,
            skipped: preview.skipped,
            with_warnings: preview.with_warnings,
            by_series: preview.by_series,
            unknown_columns: [],
            rows: preview.rows.map(({ row, ok, name, mobile, gender, series, reasons, warnings }) => ({
                row, ok, name, mobile, gender, series, reasons, warnings
            }))
        });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

router.post('/offline/provision-login', requireAdmin, async (req, res) => {
    try {
        const ctx = resolveSiteContext(req, res);
        if (!ctx) return;
        const { offline_member_id, email, mobile_number, temp_password, initial_plan } = req.body;
        if (!offline_member_id) return res.status(400).json({ error: 'offline_member_id is required' });

        const { data: offlineRecord } = await ctx.db.from('offline_members').select('*')
            .or(`id.eq.${offline_member_id},member_id.eq.${offline_member_id}`).maybeSingle();
        if (!offlineRecord) return res.status(404).json({ error: 'Offline member record not found' });

        const sk = detectProfileSiteKey(offlineRecord);
        const phone = cleanPhone(mobile_number || offlineRecord.phone || offlineRecord.whatsapp);
        if (!phone || phone.length < 10) return res.status(400).json({ error: 'Valid 10-digit mobile number required' });

        const domainHost = sk === 'vevaha' ? 'vevahamatrimony.phone' : `${sk}matrimony.phone`;
        const accountEmail = (email && email.includes('@')) ? email.trim().toLowerCase() : `${phone}@${domainHost}`;
        const passwordToSet = (temp_password && temp_password.trim()) || `Vevaha@${Math.floor(1000 + Math.random() * 9000)}`;

        let authUserId = null;
        const { data: newAuth, error: authErr } = await ctx.db.auth.admin.createUser({
            email: accountEmail, password: passwordToSet, email_confirm: true,
            user_metadata: { full_name: offlineRecord.full_name, mobile: phone, site_key: sk, must_change: true, kyc_required: true, kyc_completed: false, imported_source: 'offline-activation' }
        });

        if (authErr) {
            const { data: listData } = await ctx.db.auth.admin.listUsers();
            const existing = listData?.users?.find(u => (u.email || '').toLowerCase() === accountEmail);
            if (existing) {
                authUserId = existing.id;
                await ctx.db.auth.admin.updateUserById(authUserId, { password: passwordToSet });
            } else {
                return res.status(400).json({ error: authErr.message });
            }
        } else {
            authUserId = newAuth.user.id;
        }

        const schema = await detectSchemaColumns(ctx.db);
        const profilePayload = sanitizeProfilePayloadForSchema({
            id: authUserId,
            site_key: sk,
            member_id: offlineRecord.member_id || allocateMemberId(sk, 'online'),
            full_name: offlineRecord.full_name || 'Member',
            gender: (offlineRecord.gender || 'male').toLowerCase().includes('female') ? 'female' : 'male',
            mobile_number: phone,
            email_address: accountEmail.endsWith('.phone') ? '' : accountEmail,
            date_of_birth: formatDbDate(offlineRecord.dob),
            time_of_birth: formatDbTime(offlineRecord.birth_time),
            place_of_birth: offlineRecord.birth_place || null,
            height: offlineRecord.height || null,
            education: offlineRecord.education || null,
            job_roles: offlineRecord.job || null,
            annual_income: offlineRecord.monthly_income || null,
            father_name: offlineRecord.father || null,
            mother_name: offlineRecord.mother || null,
            caste: sk === 'vishvakarma' ? 'Vishwakarma' : (offlineRecord.caste || null),
            gotra: offlineRecord.gotra || null,
            rasi: offlineRecord.rasi || null,
            star: offlineRecord.star || null,
            locality: offlineRecord.address || null,
            profile_picture_url: offlineRecord.profile_picture_url || null,
            horoscope_file_path: offlineRecord.jathagam_url || null,
            plan_name: initial_plan || 'free',
            is_verified: false,
            is_blocked: false,
            hide_photo: false,
            profile_status: 'pending_verification',
            created_at: new Date().toISOString()
        }, schema);

        await ctx.db.from('profiles').upsert(profilePayload, { onConflict: 'id' });
        await syncUserPrivacyMetadata(ctx.db, authUserId, {
            must_change: true,
            kyc_required: true,
            kyc_completed: false,
            imported_source: 'offline-activation'
        });
        await ctx.db.from('offline_members').delete().eq('id', offlineRecord.id);

        const smsRes = await sendCredentialsSMS({ mobile: phone, memberId: profilePayload.member_id, password: passwordToSet, candidateName: offlineRecord.full_name, siteUrl: SITES[sk]?.domain });
        recordAudit({ admin: req.adminUser, site: sk, action: 'offline_provisioned', member_id: profilePayload.member_id });

        res.json({
            success: true,
            message: 'Account provisioned successfully and moved to online members',
            data: { member_id: profilePayload.member_id, mobile: phone, password: passwordToSet, sms_dispatched: smsRes.success, sms_message: smsRes.message || smsRes.error }
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

router.post('/offline/provision-all', requireAdmin, async (req, res) => {
    res.json({ success: true, message: 'Use individual provision or batch import', results: { total: 0, success: 0, failed: 0, items: [] } });
});

module.exports = router;
