import pg from 'pg';
import crypto from 'crypto';
import dotenv from 'dotenv';

dotenv.config();
const { Pool } = pg;

const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

const ALGO = 'aes-256-gcm';
const KEY = Buffer.from(process.env.ENCRYPTION_KEY, 'hex');

export function encrypt(text) {
    if (!text) return null;
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(ALGO, KEY, iv);
    let encrypted = cipher.update(text, 'utf8', 'hex');
    encrypted += cipher.final('hex');
    const authTag = cipher.getAuthTag().toString('hex');
    return `${iv.toString('hex')}:${authTag}:${encrypted}`;
}

export function decrypt(hash) {
    if (!hash) return null;
    const [ivHex, authTagHex, encrypted] = hash.split(':');
    const decipher = crypto.createDecipheriv(ALGO, KEY, Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
    let decrypted = decipher.update(encrypted, 'hex', 'utf8');
    decrypted += decipher.final('utf8');
    return decrypted;
}

export async function initDb() {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS users (
                user_id TEXT PRIMARY KEY,
                steam_id_encrypted TEXT
            );
            CREATE TABLE IF NOT EXISTS watchlist (
                user_id TEXT,
                app_id TEXT,
                game_name TEXT,
                last_discount INTEGER DEFAULT 0,
                PRIMARY KEY (user_id, app_id)
            );
            CREATE TABLE IF NOT EXISTS user_settings (
                user_id TEXT PRIMARY KEY,
                notify_giveaways INTEGER DEFAULT 1,
                notify_drops INTEGER DEFAULT 1,
                global_feed INTEGER DEFAULT 0
            );
        `);
        console.log('✅ База данных PostgreSQL готова к работе.');
    } catch (err) {
        console.error('❌ Ошибка подключения к БД:', err.message);
    }
}

export default pool;