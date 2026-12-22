/**
 * Site Identity & Rules Configuration — Vevaha Matrimony
 */
module.exports = {
    siteKey: process.env.SITE_KEY || 'vevaha',
    siteName: process.env.SITE_NAME || 'Vevaha Matrimony',
    shortName: 'VevahaMatrimony',
    domain: process.env.FRONTEND_URL || 'https://www.vevahamatrimony.com',
    memberIdPrefix: process.env.MEMBER_ID_PREFIX || 'VM',
    supportEmail: process.env.SMTP_USER || 'vevahamatrimonydb@gmail.com',
    supportPhone: process.env.SUPPORT_PHONE || '+91 9487161672',
    communityRestriction: {
        enabled: false
    },
    remarriageRules: {
        enabled: false
    }
};
