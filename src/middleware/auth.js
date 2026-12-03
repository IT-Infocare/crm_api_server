const { verify } = require('../utils/jwt');

const ROLES = ['admin', 'management', 'branch_sales', 'kerala_back_office', 'viewer'];

/** Maps stored/legacy role text to a canonical role. Unknown values get least privilege. */
function normalizeRole(role) {
  const r = String(role || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (ROLES.includes(r)) return r;
  const legacy = {
    manager: 'management', sales: 'branch_sales', sales_representative: 'branch_sales',
    sales_rep: 'branch_sales', kerala_backoffice: 'kerala_back_office', back_office: 'kerala_back_office',
  };
  return legacy[r] || 'viewer';
}

const unauthorized = (res, msg) => res.status(401).json({ success: false, message: msg || 'Authentication required' });

// Paths (relative to the API prefix) reachable without a token.
const PUBLIC = [
  ['POST', '/auth/login'],
  ['POST', '/auth/forgot-password'],
  ['POST', '/auth/reset-password'],
  ['POST', '/auth/change-password'], // verifies the current password itself
  ['GET', '/health'],
];

// Mutating calls a viewer may still make (no data change).
const VIEWER_ALLOWED = [['POST', '/auth/logout'], ['POST', '/auth/refresh'], ['POST', '/ai/rewrite-email']];
const matches = (list, method, path) => list.some(([m, p]) => m === method && p === path.replace(/\/+$/, ''));

/** Mounted on the API prefix: authenticates and blocks viewer writes. */
function authenticate(req, res, next) {
  if (matches(PUBLIC, req.method, req.path) || req.method === 'OPTIONS') return next();
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  if (!m) return unauthorized(res);
  let payload;
  try { payload = verify(m[1].trim()); } catch (err) {
    console.error('[Auth]', err.message);
    return res.status(500).json({ success: false, message: 'Server authentication is not configured' });
  }
  if (!payload || !payload.sub) return unauthorized(res, 'Invalid or expired token');
  req.user = { id: String(payload.sub), role: normalizeRole(payload.role), branch: payload.branch || null };

  const mutating = !['GET', 'HEAD'].includes(req.method);
  if (req.user.role === 'viewer' && mutating && !matches(VIEWER_ALLOWED, req.method, req.path)) {
    return res.status(403).json({ success: false, message: 'Viewers have read-only access' });
  }
  next();
}

/** Route guard: allowed roles (always applied). */
const requireRole = (...roles) => (req, res, next) => {
  if (!req.user) return unauthorized(res);
  if (!roles.includes(req.user.role)) return res.status(403).json({ success: false, message: 'You do not have permission to perform this action' });
  next();
};

/** Guard that only applies to non-GET methods (admin-managed reference data). */
const requireRoleForWrites = (...roles) => (req, res, next) =>
  (req.method === 'GET' || req.method === 'HEAD') ? next() : requireRole(...roles)(req, res, next);

module.exports = { authenticate, requireRole, requireRoleForWrites, normalizeRole, ROLES };
