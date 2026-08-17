import jwt from 'jsonwebtoken';
import { getDb } from '../utils/db.js';

export function requireAdmin(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const token = auth.slice(7);
  try {
    const db = getDb();
    const secret = db.prepare("SELECT value FROM admin_settings WHERE key = 'admin_jwt_secret'").get()?.value;
    if (!secret) return res.status(500).json({ error: 'JWT secret not configured' });

    const payload = jwt.verify(token, secret);
    req.admin = payload;
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}
