const router = require('express').Router();
const ExcelJS = require('exceljs');
const { supabaseAdmin } = require('../lib/supabase');
const { requireAdmin, generateAdminToken } = require('../middleware/adminAuth');

// Default Admin configuration from environment or secure fallbacks
const ADMIN_CONFIG = {
    email: (process.env.ADMIN_EMAIL || 'admin@vevahamatrimony.com').toLowerCase(),
    password: process.env.ADMIN_PASSWORD || 'VevahaAdmin@2026',
    supportEmail: (process.env.SUPPORT_EMAIL || 'support@vevahamatrimony.com').toLowerCase(),
    supportPassword: process.env.SUPPORT_PASSWORD || 'VevahaSupport@2026'
};

// Date & Time formatting helpers for PostgreSQL
function formatDbDate(val) {
    if (!val) return null;
    const str = String(val).trim();
    if (!str) return null;
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;

    // DD-MM-YYYY or DD/MM/YYYY
    const dmy = str.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
    if (dmy) {
        const d = dmy[1].padStart(2, '0');
        const m = dmy[2].padStart(2, '0');
        const y = dmy[3];
        return `${y}-${m}-${d}`;
    }

    // Standard JS Date parse fallback
    const dt = new Date(str);
    if (!isNaN(dt.getTime())) {
        return dt.toISOString().split('T')[0];
    }
    return null;
}

function formatDbTime(val) {
    if (!val) return null;
    const str = String(val).trim();
    if (!str) return null;

    // Check HH:MM or HH:MM:SS
    const timeMatch = str.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?/);
    if (timeMatch) {
        const h = timeMatch[1].padStart(2, '0');
        const m = timeMatch[2];
        const s = timeMatch[3] ? timeMatch[3] : '00';
        return `${h}:${m}:${s}`;
    }
    return null;
}

// ══════════════════════════════════════════════════════════════
// 1. ADMIN AUTHENTICATION
// ══════════════════════════════════════════════════════════════

/**
 * POST /api/admin/auth/login
 * Authenticates admin credentials and returns an Admin JWT
 */
router.post('/auth/login', async (req, res) => {
    try {
        const { email, password } = req.body;
        if (!email || !password) {
            return res.status(400).json({ success: false, error: 'Email and password are required' });
        }

        const inputEmail = email.trim().toLowerCase();
        const inputPassword = password.trim();

        // 1. Check primary environment / hardcoded admin credentials
        if (
            (inputEmail === ADMIN_CONFIG.email && inputPassword === ADMIN_CONFIG.password) ||
            (inputEmail === ADMIN_CONFIG.supportEmail && inputPassword === ADMIN_CONFIG.supportPassword)
        ) {
            const token = generateAdminToken({
                id: 'admin-root',
                email: inputEmail,
                name: inputEmail.includes('support') ? 'Vevaha Support Lead' : 'Platform Administrator'
            });

            return res.json({
                success: true,
                message: 'Admin authentication successful',
                token,
                admin: {
                    id: 'admin-root',
                    email: inputEmail,
                    name: inputEmail.includes('support') ? 'Vevaha Support Lead' : 'Platform Administrator',
                    role: 'admin'
                }
            });
        }

        // 2. Fallback: Authenticate against Supabase auth users
        try {
            const { data: authData, error: authErr } = await supabaseAdmin.auth.signInWithPassword({
                email: inputEmail,
                password: inputPassword
            });

            if (!authErr && authData?.user) {
                const user = authData.user;
                let isAdmin = false;

                // Check profile for is_admin flag
                try {
                    const { data: profile } = await supabaseAdmin
                        .from('profiles')
                        .select('is_admin, full_name')
                        .eq('id', user.id)
                        .maybeSingle();

                    if (profile && profile.is_admin === true) {
                        isAdmin = true;
                    }
                } catch (_) {}

                // If user is from admin domain or verified is_admin
                if (isAdmin || inputEmail === ADMIN_CONFIG.email) {
                    const token = generateAdminToken({
                        id: user.id,
                        email: user.email,
                        name: user.user_metadata?.full_name || 'Database Administrator'
                    });

                    return res.json({
                        success: true,
                        message: 'Admin authentication successful',
                        token,
                        admin: {
                            id: user.id,
                            email: user.email,
                            name: user.user_metadata?.full_name || 'Database Administrator',
                            role: 'admin'
                        }
                    });
                }
            }
        } catch (_) {}

        return res.status(401).json({ success: false, error: 'Invalid admin credentials' });
    } catch (err) {
        console.error('[Admin Login] Error:', err);
        res.status(500).json({ success: false, error: 'Internal server error during admin login' });
    }
});

/**
 * GET /api/admin/auth/me
 * Retrieves current admin profile
 */
router.get('/auth/me', requireAdmin, (req, res) => {
    res.json({
        success: true,
        admin: req.adminUser
    });
});

// ══════════════════════════════════════════════════════════════
// 2. DASHBOARD OVERVIEW & METRICS
// ══════════════════════════════════════════════════════════════

/**
 * GET /api/admin/metrics
 * Returns real-time platform statistics & KPI counters
 */
router.get('/metrics', requireAdmin, async (req, res) => {
    try {
        // Run metric queries in parallel for maximum speed
        const [
            liveMembersRes,
            offlineMembersRes,
            activatedOfflineRes,
            paidSubscribersRes,
            paymentsRes,
            pendingKycRes,
            todaySignupsRes,
            recentMembersRes,
            recentPaymentsRes
        ] = await Promise.all([
            // 1. Total Live Members
            supabaseAdmin.from('profiles').select('id', { count: 'exact', head: true }),
            // 2. Total Offline Members
            supabaseAdmin.from('offline_members').select('id', { count: 'exact', head: true }),
            // 3. Activated Offline Accounts
            supabaseAdmin.from('offline_members').select('id', { count: 'exact', head: true }).eq('status', 'activated'),
            // 4. Paid Subscribers
            supabaseAdmin.from('profiles').select('id', { count: 'exact', head: true }).in('plan_name', ['silver', 'gold', 'diamond', 'vip']),
            // 5. All Paid Transactions for Revenue Sum
            supabaseAdmin.from('payments').select('amount, status').in('status', ['paid', 'captured']),
            // 6. Pending KYC Reviews
            supabaseAdmin.from('profiles').select('id', { count: 'exact', head: true }).or('is_verified.is.null,is_verified.eq.false').not('profile_picture_url', 'is', null),
            // 7. Today's New Signups
            supabaseAdmin.from('profiles').select('id', { count: 'exact', head: true }).gte('created_at', new Date().toISOString().split('T')[0] + 'T00:00:00.000Z'),
            // 8. Recent 8 Live Members
            supabaseAdmin.from('profiles').select('id, member_id, full_name, mobile_number, email_address, gender, plan_name, is_verified, created_at, profile_picture_url').order('created_at', { ascending: false }).limit(8),
            // 9. Recent 8 Payments
            supabaseAdmin.from('payments').select('id, user_id, plan_name, amount, status, method, razorpay_payment_id, created_at').order('created_at', { ascending: false }).limit(8)
        ]);

        // Calculate total gross revenue
        let totalRevenue = 0;
        let mtdRevenue = 0;
        const currentMonthPrefix = new Date().toISOString().slice(0, 7); // e.g. "2026-11"

        if (paymentsRes.data && Array.isArray(paymentsRes.data)) {
            paymentsRes.data.forEach(p => {
                const amt = Number(p.amount) || 0;
                // Payments amount is stored in paise (100 paise = 1 INR) unless smaller than 1000
                const inr = amt > 1000 ? amt / 100 : amt;
                totalRevenue += inr;
            });
        }

        // Enrich recent payments with member info
        const enrichedPayments = [];
        if (recentPaymentsRes.data) {
            for (const pay of recentPaymentsRes.data) {
                let memberName = 'Unknown Member';
                let memberId = 'N/A';
                if (pay.user_id) {
                    const { data: member } = await supabaseAdmin.from('profiles').select('member_id, full_name').eq('id', pay.user_id).maybeSingle();
                    if (member) {
                        memberName = member.full_name;
                        memberId = member.member_id;
                    }
                }
                enrichedPayments.push({
                    ...pay,
                    member_id: memberId,
                    member_name: memberName
                });
            }
        }

        res.json({
            success: true,
            metrics: {
                totalLiveMembers: liveMembersRes.count || 0,
                totalOfflineMembers: offlineMembersRes.count || 0,
                activatedOfflineAccounts: activatedOfflineRes.count || 0,
                paidSubscribers: paidSubscribersRes.count || 0,
                grossRevenue: Math.round(totalRevenue),
                pendingKyc: pendingKycRes.count || 0,
                todaySignups: todaySignupsRes.count || 0
            },
            recentMembers: recentMembersRes.data || [],
            recentPayments: enrichedPayments
        });
    } catch (err) {
        console.error('[Admin Metrics] Error:', err);
        res.status(500).json({ success: false, error: 'Failed to fetch platform metrics: ' + err.message });
    }
});

// ══════════════════════════════════════════════════════════════
// 3. LIVE MEMBER MANAGEMENT (CRUD)
// ══════════════════════════════════════════════════════════════

/**
 * GET /api/admin/members
 * Directory of live profiles with search, filter, pagination
 */
router.get('/members', requireAdmin, async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
        const offset = (page - 1) * limit;

        const { search, gender, plan, verification, status, sort } = req.query;

        let query = supabaseAdmin.from('profiles').select('*', { count: 'exact' });

        // Search Filter
        if (search && search.trim()) {
            const s = search.trim();
            query = query.or(`member_id.ilike.%${s}%,full_name.ilike.%${s}%,mobile_number.ilike.%${s}%,email_address.ilike.%${s}%,city.ilike.%${s}%`);
        }

        // Gender Filter
        if (gender && gender !== 'all') {
            query = query.ilike('gender', gender);
        }

        // Plan Filter
        if (plan && plan !== 'all') {
            query = query.ilike('plan_name', plan);
        }

        // Verification Filter
        if (verification === 'verified') {
            query = query.eq('is_verified', true);
        } else if (verification === 'pending') {
            query = query.or('is_verified.is.null,is_verified.eq.false');
        }

        // Status Filter (Blocked / Active)
        if (status === 'blocked') {
            query = query.eq('is_blocked', true);
        } else if (status === 'active') {
            query = query.or('is_blocked.is.null,is_blocked.eq.false');
        }

        // Sorting
        if (sort === 'oldest') {
            query = query.order('created_at', { ascending: true });
        } else if (sort === 'name') {
            query = query.order('full_name', { ascending: true });
        } else if (sort === 'member_id') {
            query = query.order('member_id', { ascending: true });
        } else {
            // Default newest first
            query = query.order('created_at', { ascending: false });
        }

        // Pagination
        query = query.range(offset, offset + limit - 1);

        const { data: members, count, error } = await query;
        if (error) throw error;

        res.json({
            success: true,
            members: members || [],
            total: count || 0,
            page,
            limit,
            totalPages: Math.ceil((count || 0) / limit)
        });
    } catch (err) {
        console.error('[Admin Members] Error:', err);
        res.status(500).json({ success: false, error: 'Failed to fetch members: ' + err.message });
    }
});

/**
 * GET /api/admin/members/:id
 * Complete 85+ field profile details for a single member
 */
router.get('/members/:id', requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;

        // Try lookup by UUID or member_id
        let { data: member, error } = await supabaseAdmin
            .from('profiles')
            .select('*')
            .or(`id.eq.${id},member_id.eq.${id}`)
            .maybeSingle();

        if (error || !member) {
            return res.status(404).json({ success: false, error: 'Member not found' });
        }

        // Also fetch user's payment history
        const { data: payments } = await supabaseAdmin
            .from('payments')
            .select('*')
            .eq('user_id', member.id)
            .order('created_at', { ascending: false });

        // Retrieve auth email if profile email is missing
        let authEmail = null;
        try {
            const { data: authUser } = await supabaseAdmin.auth.admin.getUserById(member.id);
            if (authUser?.user?.email) authEmail = authUser.user.email;
        } catch (_) {}

        res.json({
            success: true,
            member: {
                ...member,
                auth_email: authEmail,
                payments: payments || []
            }
        });
    } catch (err) {
        console.error('[Admin Member Detail] Error:', err);
        res.status(500).json({ success: false, error: 'Failed to retrieve profile: ' + err.message });
    }
});

/**
 * POST /api/admin/members
 * Manually register a new member profile from the Admin Panel
 */
router.post('/members', requireAdmin, async (req, res) => {
    try {
        const {
            full_name,
            gender,
            mobile_number,
            email_address,
            password,
            date_of_birth,
            time_of_birth,
            place_of_birth,
            caste,
            religion,
            education,
            job_roles,
            annual_income,
            city,
            state,
            plan_name,
            is_verified
        } = req.body;

        if (!full_name || !mobile_number) {
            return res.status(400).json({ success: false, error: 'Full name and mobile number are required' });
        }

        const cleanMobile = String(mobile_number).replace(/\D/g, '').slice(-10);
        const tempEmail = email_address && email_address.includes('@')
            ? email_address.trim().toLowerCase()
            : `${cleanMobile}@vevahamatrimony.phone`;
        const tempPassword = password || `Vevaha@${Math.floor(1000 + Math.random() * 9000)}`;

        // 1. Create Supabase Auth User
        const { data: authData, error: authError } = await supabaseAdmin.auth.admin.createUser({
            email: tempEmail,
            password: tempPassword,
            email_confirm: true,
            user_metadata: { full_name, mobile: cleanMobile }
        });

        if (authError || !authData?.user) {
            return res.status(400).json({ success: false, error: 'Failed to create auth user: ' + (authError?.message || 'Unknown error') });
        }

        const userId = authData.user.id;
        const newMemberId = 'VM' + Math.floor(10000000 + Math.random() * 90000000);

        // 2. Insert Profile
        const profileData = {
            id: userId,
            member_id: newMemberId,
            full_name,
            gender: gender || 'male',
            mobile_number: cleanMobile,
            email_address: email_address || '',
            date_of_birth: date_of_birth || null,
            time_of_birth: time_of_birth || null,
            place_of_birth: place_of_birth || null,
            caste: caste || '',
            religion: religion || 'Hindu',
            education: education || '',
            job_roles: job_roles || '',
            annual_income: annual_income || '',
            city: city || '',
            state: state || 'Tamil Nadu',
            plan_name: plan_name || 'free',
            is_verified: is_verified === true || is_verified === 'true',
            created_at: new Date().toISOString()
        };

        const { data: newProfile, error: profileError } = await supabaseAdmin
            .from('profiles')
            .insert([profileData])
            .select()
            .single();

        if (profileError) {
            // Clean up auth user if profile insert fails
            await supabaseAdmin.auth.admin.deleteUser(userId);
            throw profileError;
        }

        res.json({
            success: true,
            message: 'Member created successfully',
            member: newProfile,
            credentials: {
                login_identifier: cleanMobile,
                email: tempEmail,
                temporary_password: tempPassword
            }
        });
    } catch (err) {
        console.error('[Admin Create Member] Error:', err);
        res.status(500).json({ success: false, error: 'Failed to create member: ' + err.message });
    }
});

/**
 * PUT /api/admin/members/:id
 * Updates any attribute of a member profile (biodata, plan, verification, ban status)
 */
router.put('/members/:id', requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const updates = { ...req.body };

        // Prevent modification of primary id
        delete updates.id;

        // If plan is being changed, calculate plan expiry
        if (updates.plan_name && updates.plan_name !== 'free' && !updates.plan_expiry_date) {
            const months = updates.plan_name === 'vip' ? 12 : (updates.plan_name === 'diamond' ? 6 : 3);
            updates.plan_expiry_date = new Date(Date.now() + months * 30 * 24 * 60 * 60 * 1000).toISOString();
        }

        // Identify profile by UUID or member_id
        const { data: existing } = await supabaseAdmin
            .from('profiles')
            .select('id')
            .or(`id.eq.${id},member_id.eq.${id}`)
            .maybeSingle();

        if (!existing) {
            return res.status(404).json({ success: false, error: 'Member not found' });
        }

        const { data: updated, error } = await supabaseAdmin
            .from('profiles')
            .update(updates)
            .eq('id', existing.id)
            .select()
            .single();

        if (error) throw error;

        res.json({
            success: true,
            message: 'Member profile updated successfully',
            member: updated
        });
    } catch (err) {
        console.error('[Admin Update Member] Error:', err);
        res.status(500).json({ success: false, error: 'Failed to update member: ' + err.message });
    }
});

/**
 * DELETE /api/admin/members/:id
 * Permanently deletes or cascades member profile and auth user
 */
router.delete('/members/:id', requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;

        const { data: member } = await supabaseAdmin
            .from('profiles')
            .select('id, member_id, full_name')
            .or(`id.eq.${id},member_id.eq.${id}`)
            .maybeSingle();

        if (!member) {
            return res.status(404).json({ success: false, error: 'Member not found' });
        }

        // Delete from profiles
        await supabaseAdmin.from('profiles').delete().eq('id', member.id);

        // Delete associated auth user
        try {
            await supabaseAdmin.auth.admin.deleteUser(member.id);
        } catch (_) {}

        res.json({
            success: true,
            message: `Member ${member.member_id} (${member.full_name}) has been deleted successfully`
        });
    } catch (err) {
        console.error('[Admin Delete Member] Error:', err);
        res.status(500).json({ success: false, error: 'Failed to delete member: ' + err.message });
    }
});

// ══════════════════════════════════════════════════════════════
// 4. OFFLINE MEMBER ARCHIVE & LOGIN PROVISIONING (CORE FEATURE)
// ══════════════════════════════════════════════════════════════

/**
 * GET /api/admin/offline-members
 * Directory of historical imported members from Excel archives
 */
router.get('/offline-members', requireAdmin, async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
        const offset = (page - 1) * limit;

        const { search, status, gender, caste } = req.query;

        let query = supabaseAdmin.from('offline_members').select('*', { count: 'exact' });

        // Search Filter
        if (search && search.trim()) {
            const s = search.trim();
            query = query.or(`member_id.ilike.%${s}%,full_name.ilike.%${s}%,phone.ilike.%${s}%,whatsapp.ilike.%${s}%,caste.ilike.%${s}%`);
        }

        // Status Filter
        if (status === 'activated') {
            query = query.eq('status', 'activated');
        } else if (status === 'unactivated') {
            query = query.or('status.is.null,status.neq.activated');
        }

        // Gender Filter
        if (gender && gender !== 'all') {
            query = query.ilike('gender', gender);
        }

        // Caste Filter
        if (caste && caste !== 'all') {
            query = query.ilike('caste', caste);
        }

        // Sort by ID or created
        query = query.order('id', { ascending: false }).range(offset, offset + limit - 1);

        const { data: members, count, error } = await query;
        if (error) throw error;

        res.json({
            success: true,
            members: members || [],
            total: count || 0,
            page,
            limit,
            totalPages: Math.ceil((count || 0) / limit)
        });
    } catch (err) {
        console.error('[Admin Offline Members] Error:', err);
        res.status(500).json({ success: false, error: 'Failed to fetch offline archive: ' + err.message });
    }
});

/**
 * POST /api/admin/offline/provision-login
 * CORE FEATURE: Activates an offline member by creating auth credentials,
 * migrating their biodata to profiles, and enabling web login
 */
router.post('/offline/provision-login', requireAdmin, async (req, res) => {
    try {
        const {
            offline_member_id,
            email,
            mobile_number,
            temp_password,
            initial_plan,
            send_notification
        } = req.body;

        if (!offline_member_id) {
            return res.status(400).json({ success: false, error: 'offline_member_id is required' });
        }

        // 1. Fetch offline record
        const { data: offlineRecord, error: fetchErr } = await supabaseAdmin
            .from('offline_members')
            .select('*')
            .or(`id.eq.${offline_member_id},member_id.eq.${offline_member_id}`)
            .maybeSingle();

        if (fetchErr || !offlineRecord) {
            return res.status(404).json({ success: false, error: 'Offline member record not found' });
        }

        // 2. Determine Mobile Number
        let phone = mobile_number || offlineRecord.phone || offlineRecord.whatsapp || '';
        phone = String(phone).replace(/\D/g, '').slice(-10);

        if (!phone || phone.length < 10) {
            return res.status(400).json({
                success: false,
                error: 'A valid 10-digit mobile number is required to provision account login'
            });
        }

        // 3. Determine Account Email (with mobile-first fallback)
        let accountEmail = null;
        let isSyntheticEmail = false;

        if (email && email.trim() && email.includes('@')) {
            accountEmail = email.trim().toLowerCase();
        } else {
            // Case B: No email provided — use deterministic mobile phone email
            accountEmail = `${phone}@vevahamatrimony.phone`;
            isSyntheticEmail = true;
        }

        // 4. Temporary Password
        const passwordToSet = temp_password && temp_password.trim()
            ? temp_password.trim()
            : `Vevaha@${Math.floor(1000 + Math.random() * 9000)}`;

        let authUserId = null;

        // 5. Create or Retrieve Supabase Auth User
        const { data: newAuth, error: authErr } = await supabaseAdmin.auth.admin.createUser({
            email: accountEmail,
            password: passwordToSet,
            email_confirm: true,
            user_metadata: {
                full_name: offlineRecord.full_name,
                mobile: phone,
                offline_member_id: offlineRecord.member_id
            }
        });

        if (authErr) {
            // Check if user already exists
            if (authErr.message.includes('already registered') || authErr.code === 'email_exists') {
                // Find existing auth user
                const { data: listData } = await supabaseAdmin.auth.admin.listUsers();
                const existingAuth = listData?.users?.find(u => (u.email || '').toLowerCase() === accountEmail);
                if (existingAuth) {
                    authUserId = existingAuth.id;
                    // Update password to the new temporary password
                    await supabaseAdmin.auth.admin.updateUserById(authUserId, { password: passwordToSet });
                } else {
                    return res.status(400).json({ success: false, error: 'Auth user conflict: ' + authErr.message });
                }
            } else {
                return res.status(400).json({ success: false, error: 'Failed to create auth user: ' + authErr.message });
            }
        } else if (newAuth?.user) {
            authUserId = newAuth.user.id;
        }

        // 6. Migrate and Upsert into profiles
        const plan = initial_plan || 'free';
        let planExpiry = null;
        if (plan !== 'free') {
            const months = plan === 'vip' ? 12 : (plan === 'diamond' ? 6 : 3);
            planExpiry = new Date(Date.now() + months * 30 * 24 * 60 * 60 * 1000).toISOString();
        }

        const profilePayload = {
            id: authUserId,
            member_id: offlineRecord.member_id || ('VM' + Math.floor(10000000 + Math.random() * 90000000)),
            full_name: offlineRecord.full_name || 'Member',
            gender: (offlineRecord.gender || 'male').toLowerCase().includes('female') ? 'female' : 'male',
            mobile_number: phone,
            email_address: isSyntheticEmail ? '' : accountEmail,
            date_of_birth: formatDbDate(offlineRecord.dob),
            time_of_birth: formatDbTime(offlineRecord.birth_time),
            place_of_birth: offlineRecord.birth_place || null,
            height: offlineRecord.height || null,
            education: offlineRecord.education || null,
            job_roles: offlineRecord.job || null,
            annual_income: offlineRecord.monthly_income || null,
            father_name: offlineRecord.father || null,
            mother_name: offlineRecord.mother || null,
            caste: offlineRecord.caste || null,
            gotra: offlineRecord.gotra || null,
            rasi: offlineRecord.rasi || null,
            star: offlineRecord.star || null,
            locality: offlineRecord.address || null,
            profile_picture_url: offlineRecord.profile_picture_url || null,
            horoscope_file_path: offlineRecord.jathagam_url || null,
            plan_name: plan,
            plan_expiry_date: planExpiry,
            is_verified: true, // Trusted verified offline source
            is_blocked: false,
            created_at: new Date().toISOString()
        };

        const { error: upsertErr } = await supabaseAdmin
            .from('profiles')
            .upsert(profilePayload, { onConflict: 'id' });

        if (upsertErr) {
            console.error('[Provision Upsert Error]:', upsertErr);
            throw upsertErr;
        }

        // 7. Update Offline Member Status
        await supabaseAdmin
            .from('offline_members')
            .update({
                status: 'activated'
            })
            .eq('id', offlineRecord.id);

        // 8. Generate WhatsApp notification link
        const siteUrl = process.env.FRONTEND_URL || 'https://www.vevahamatrimony.com';
        const waMessage = encodeURIComponent(
            `Vanakkam ${offlineRecord.full_name},\n\n` +
            `Your VevahaMatrimony digital account is now activated!\n\n` +
            `Member ID: ${profilePayload.member_id}\n` +
            `Login Username: ${phone} (or ${accountEmail})\n` +
            `Password: ${passwordToSet}\n` +
            `Login Link: ${siteUrl}/login.html\n\n` +
            `You can now sign in to view matching profiles and receive interest requests!`
        );
        const waUrl = `https://api.whatsapp.com/send?phone=91${phone}&text=${waMessage}`;

        res.json({
            success: true,
            message: 'Offline member successfully activated with digital credentials',
            data: {
                member_id: profilePayload.member_id,
                full_name: offlineRecord.full_name,
                auth_user_id: authUserId,
                login_identifier: phone,
                account_email: accountEmail,
                temp_password: passwordToSet,
                plan_name: plan,
                whatsapp_url: waUrl,
                activated_at: new Date().toISOString()
            }
        });
    } catch (err) {
        console.error('[Admin Provision Login] Error:', err);
        res.status(500).json({ success: false, error: 'Failed to provision login: ' + err.message });
    }
});

// ══════════════════════════════════════════════════════════════
// 5. PAYMENT & FINANCIAL LEDGER DASHBOARD
// ══════════════════════════════════════════════════════════════

/**
 * GET /api/admin/payments
 * Complete transaction audit ledger with revenue summaries and filters
 */
router.get('/payments', requireAdmin, async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
        const offset = (page - 1) * limit;

        const { search, status, plan, startDate, endDate } = req.query;

        let query = supabaseAdmin.from('payments').select('*', { count: 'exact' });

        if (status && status !== 'all') {
            query = query.eq('status', status);
        }

        if (plan && plan !== 'all') {
            query = query.ilike('plan_name', plan);
        }

        if (startDate) {
            query = query.gte('created_at', new Date(startDate).toISOString());
        }

        if (endDate) {
            query = query.lte('created_at', new Date(endDate + 'T23:59:59.999Z').toISOString());
        }

        if (search && search.trim()) {
            const s = search.trim();
            query = query.or(`razorpay_payment_id.ilike.%${s}%,razorpay_order_id.ilike.%${s}%`);
        }

        query = query.order('created_at', { ascending: false }).range(offset, offset + limit - 1);

        const { data: payments, count, error } = await query;
        if (error) throw error;

        // Enrich payments with member information
        const enriched = [];
        if (payments) {
            for (const pay of payments) {
                let memberInfo = { member_id: 'N/A', full_name: 'Direct Customer', phone: 'N/A' };
                if (pay.user_id) {
                    const { data: profile } = await supabaseAdmin
                        .from('profiles')
                        .select('member_id, full_name, mobile_number')
                        .eq('id', pay.user_id)
                        .maybeSingle();

                    if (profile) {
                        memberInfo = {
                            member_id: profile.member_id,
                            full_name: profile.full_name,
                            phone: profile.mobile_number
                        };
                    }
                }

                const rawAmt = Number(pay.amount) || 0;
                const inr = rawAmt > 1000 ? rawAmt / 100 : rawAmt;

                enriched.push({
                    ...pay,
                    inr_amount: inr,
                    ...memberInfo
                });
            }
        }

        res.json({
            success: true,
            payments: enriched,
            total: count || 0,
            page,
            limit,
            totalPages: Math.ceil((count || 0) / limit)
        });
    } catch (err) {
        console.error('[Admin Payments] Error:', err);
        res.status(500).json({ success: false, error: 'Failed to fetch payments ledger: ' + err.message });
    }
});

/**
 * POST /api/admin/payments/manual-grant
 * Manually upgrades a member plan for offline cash/GPay/PhonePe payments
 */
router.post('/payments/manual-grant', requireAdmin, async (req, res) => {
    try {
        const { member_id, plan_name, duration_months, amount, payment_reference, notes } = req.body;

        if (!member_id || !plan_name) {
            return res.status(400).json({ success: false, error: 'member_id and plan_name are required' });
        }

        // Look up member
        const { data: profile } = await supabaseAdmin
            .from('profiles')
            .select('id, member_id, full_name, mobile_number')
            .or(`id.eq.${member_id},member_id.eq.${member_id}`)
            .maybeSingle();

        if (!profile) {
            return res.status(404).json({ success: false, error: 'Member not found' });
        }

        const months = parseInt(duration_months) || 3;
        const expiryDate = new Date(Date.now() + months * 30 * 24 * 60 * 60 * 1000).toISOString();
        const inrAmount = Number(amount) || 0;

        // 1. Update Profile Plan
        const { data: updatedProfile, error: updateErr } = await supabaseAdmin
            .from('profiles')
            .update({
                plan_name: plan_name.toLowerCase(),
                plan_expiry_date: expiryDate
            })
            .eq('id', profile.id)
            .select()
            .single();

        if (updateErr) throw updateErr;

        // 2. Insert into Payments ledger
        const paymentRecord = {
            user_id: profile.id,
            plan_name: plan_name.toLowerCase(),
            amount: inrAmount * 100, // paise
            currency: 'INR',
            status: 'paid',
            method: 'manual_admin',
            razorpay_order_id: 'offline_order_' + Date.now(),
            razorpay_payment_id: payment_reference || ('admin_ref_' + Date.now()),
            created_at: new Date().toISOString()
        };

        await supabaseAdmin.from('payments').insert([paymentRecord]);

        res.json({
            success: true,
            message: `Successfully granted ${plan_name.toUpperCase()} plan to ${profile.full_name} for ${months} months!`,
            member: updatedProfile
        });
    } catch (err) {
        console.error('[Admin Manual Grant] Error:', err);
        res.status(500).json({ success: false, error: 'Failed to record manual payment: ' + err.message });
    }
});

/**
 * GET /api/admin/payments/export
 * Downloads an Excel workbook (.xlsx) of transactions for GST and accounting
 */
router.get('/payments/export', requireAdmin, async (req, res) => {
    try {
        const { data: payments, error } = await supabaseAdmin
            .from('payments')
            .select('*')
            .order('created_at', { ascending: false })
            .limit(5000);

        if (error) throw error;

        const workbook = new ExcelJS.Workbook();
        const sheet = workbook.addWorksheet('Transactions Ledger');

        sheet.columns = [
            { header: 'Payment ID', key: 'payment_id', width: 28 },
            { header: 'Order ID', key: 'order_id', width: 28 },
            { header: 'Member ID', key: 'member_id', width: 18 },
            { header: 'Candidate Name', key: 'candidate_name', width: 24 },
            { header: 'Plan Tier', key: 'plan', width: 15 },
            { header: 'Gross Amount (INR)', key: 'gross_inr', width: 20 },
            { header: 'Base Amount (INR)', key: 'base_inr', width: 20 },
            { header: 'GST (18%)', key: 'gst_inr', width: 15 },
            { header: 'Status', key: 'status', width: 15 },
            { header: 'Payment Method', key: 'method', width: 18 },
            { header: 'Transaction Date', key: 'date', width: 24 }
        ];

        // Style header row
        sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
        sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A8A' } };

        for (const p of payments || []) {
            let memberName = 'Direct Customer';
            let memberId = 'N/A';
            if (p.user_id) {
                const { data: prof } = await supabaseAdmin
                    .from('profiles')
                    .select('member_id, full_name')
                    .eq('id', p.user_id)
                    .maybeSingle();

                if (prof) {
                    memberName = prof.full_name;
                    memberId = prof.member_id;
                }
            }

            const raw = Number(p.amount) || 0;
            const gross = raw > 1000 ? raw / 100 : raw;
            const base = (gross / 1.18).toFixed(2);
            const gst = (gross - parseFloat(base)).toFixed(2);

            sheet.addRow({
                payment_id: p.razorpay_payment_id || p.id,
                order_id: p.razorpay_order_id || 'N/A',
                member_id: memberId,
                candidate_name: memberName,
                plan: (p.plan_name || 'silver').toUpperCase(),
                gross_inr: gross.toFixed(2),
                base_inr: base,
                gst_inr: gst,
                status: (p.status || 'paid').toUpperCase(),
                method: p.method || 'Online/Razorpay',
                date: new Date(p.created_at).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })
            });
        }

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename="Vevaha_Payments_Ledger.xlsx"');

        await workbook.xlsx.write(res);
        res.end();
    } catch (err) {
        console.error('[Admin Export Payments] Error:', err);
        res.status(500).json({ success: false, error: 'Failed to export payment report' });
    }
});

// ══════════════════════════════════════════════════════════════
// 6. KYC & IDENTITY VERIFICATION CENTER
// ══════════════════════════════════════════════════════════════

/**
 * GET /api/admin/kyc/queue
 * Moderation queue of pending candidate document submissions
 */
router.get('/kyc/queue', requireAdmin, async (req, res) => {
    try {
        const page = Math.max(1, parseInt(req.query.page) || 1);
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit) || 20));
        const offset = (page - 1) * limit;

        // Fetch profiles that have document paths uploaded
        const { data: queue, count, error } = await supabaseAdmin
            .from('profiles')
            .select('id, member_id, full_name, gender, mobile_number, email_address, date_of_birth, is_verified, profile_picture_url, aadhaar_path, voter_id_path, documents_paths, created_at', { count: 'exact' })
            .or('is_verified.is.null,is_verified.eq.false')
            .order('created_at', { ascending: false })
            .range(offset, offset + limit - 1);

        if (error) throw error;

        res.json({
            success: true,
            queue: queue || [],
            total: count || 0,
            page,
            limit
        });
    } catch (err) {
        console.error('[Admin KYC Queue] Error:', err);
        res.status(500).json({ success: false, error: 'Failed to fetch KYC queue: ' + err.message });
    }
});

/**
 * POST /api/admin/kyc/:id/approve
 * Approves a candidate KYC and grants the verified badge
 */
router.post('/kyc/:id/approve', requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;

        const { data: profile, error } = await supabaseAdmin
            .from('profiles')
            .update({ is_verified: true })
            .or(`id.eq.${id},member_id.eq.${id}`)
            .select()
            .single();

        if (error) throw error;

        res.json({
            success: true,
            message: `KYC approved for ${profile.full_name} (${profile.member_id})`,
            profile
        });
    } catch (err) {
        console.error('[Admin KYC Approve] Error:', err);
        res.status(500).json({ success: false, error: 'Failed to approve KYC: ' + err.message });
    }
});

/**
 * POST /api/admin/kyc/:id/reject
 * Rejects candidate document with a reason
 */
router.post('/kyc/:id/reject', requireAdmin, async (req, res) => {
    try {
        const { id } = req.params;
        const { reason } = req.body;

        const { data: profile, error } = await supabaseAdmin
            .from('profiles')
            .update({ is_verified: false })
            .or(`id.eq.${id},member_id.eq.${id}`)
            .select()
            .single();

        if (error) throw error;

        res.json({
            success: true,
            message: `KYC marked as rejected for ${profile.full_name}. Reason: ${reason || 'Document verification failed'}`,
            profile
        });
    } catch (err) {
        console.error('[Admin KYC Reject] Error:', err);
        res.status(500).json({ success: false, error: 'Failed to reject KYC: ' + err.message });
    }
});

// ══════════════════════════════════════════════════════════════
// 7. MEMBERS EXPORT TO EXCEL
// ══════════════════════════════════════════════════════════════

/**
 * GET /api/admin/members/export
 * Downloads an Excel workbook (.xlsx) of all live members
 */
router.get('/members/export', requireAdmin, async (req, res) => {
    try {
        const { data: members, error } = await supabaseAdmin
            .from('profiles')
            .select('member_id, full_name, gender, mobile_number, email_address, caste, city, plan_name, is_verified, is_blocked, created_at')
            .order('created_at', { ascending: false })
            .limit(10000);

        if (error) throw error;

        const workbook = new ExcelJS.Workbook();
        const sheet = workbook.addWorksheet('Live Members');

        sheet.columns = [
            { header: 'Member ID', key: 'member_id', width: 18 },
            { header: 'Full Name', key: 'full_name', width: 24 },
            { header: 'Gender', key: 'gender', width: 12 },
            { header: 'Mobile Number', key: 'mobile', width: 18 },
            { header: 'Email Address', key: 'email', width: 28 },
            { header: 'Caste', key: 'caste', width: 18 },
            { header: 'City', key: 'city', width: 18 },
            { header: 'Plan Tier', key: 'plan', width: 14 },
            { header: 'Verified', key: 'verified', width: 12 },
            { header: 'Account Status', key: 'status', width: 16 },
            { header: 'Registered On', key: 'date', width: 22 }
        ];

        sheet.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
        sheet.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFBE185D' } };

        for (const m of members || []) {
            sheet.addRow({
                member_id: m.member_id,
                full_name: m.full_name,
                gender: m.gender ? m.gender.toUpperCase() : 'N/A',
                mobile: m.mobile_number || 'N/A',
                email: m.email_address || 'N/A',
                caste: m.caste || 'N/A',
                city: m.city || 'N/A',
                plan: (m.plan_name || 'free').toUpperCase(),
                verified: m.is_verified ? 'YES' : 'NO',
                status: m.is_blocked ? 'BLOCKED' : 'ACTIVE',
                date: m.created_at ? new Date(m.created_at).toLocaleDateString('en-IN') : 'N/A'
            });
        }

        res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
        res.setHeader('Content-Disposition', 'attachment; filename="Vevaha_Live_Members.xlsx"');

        await workbook.xlsx.write(res);
        res.end();
    } catch (err) {
        console.error('[Admin Export Members] Error:', err);
        res.status(500).json({ success: false, error: 'Failed to export members' });
    }
});

module.exports = router;
