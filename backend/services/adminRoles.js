// Who may use this module's administration routes. One list for every such
// route AND for the "may I?" route the page asks (GET /admin/can), so the page
// never offers what the server would refuse. checkRole also lets core's
// SUPERUSER_ROLE through, which the page cannot know by itself.
module.exports = { ADMIN_ROLES: ['administrator'] };
