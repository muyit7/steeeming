import express from 'express';
import session from 'express-session';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import axios from 'axios';
import * as cheerio from 'cheerio';
import QRCode from 'qrcode';
import SteamSession from 'steam-session';
import SteamUser from 'steam-user';
import crypto from 'crypto';
import os from 'os';
import pool, { encrypt, initDb } from './db.js';
import dotenv from 'dotenv';
import TelegramBot from 'node-telegram-bot-api';

dotenv.config();
const app = express();
const PORT = process.env.PORT || 3000;

app.set('trust proxy', 1);
await initDb();

// --- БОТ ---
const bot = new TelegramBot(process.env.BOT_TOKEN, { polling: true });
bot.onText(/\/start/, (msg) => {
    const chatId = msg.chat.id;
    const isAdmin = chatId.toString() === process.env.ADMIN_CHAT_ID;
    const opts = {
        reply_markup: {
            inline_keyboard: [[{ text: isAdmin ? "👑 Открыть Админку" : "🎮 Открыть Steam Tracker", web_app: { url: process.env.URL } }]]
        }
    };
    bot.sendMessage(chatId, "Привет! Открой трекер, добавь игры и настрой уведомления.", opts);
});

// --- БЕЗОПАСНОСТЬ ---
app.use(helmet({
    contentSecurityPolicy: {
        directives: {
            defaultSrc: ["'self'"],
            scriptSrc: ["'self'", "https://telegram.org", "https://www.donationalerts.com"],
            connectSrc: ["'self'", "https://store.steampowered.com", "wss://ws.donationalerts.com"],
            imgSrc: ["'self'", "data:", "https://store.steampowered.com", "https://cataas.com"],
            styleSrc: ["'self'", "'unsafe-inline'"]
        }
    }
}));
app.use(express.json());
app.use(session({ 
    secret: process.env.SESSION_SECRET, 
    resave: false, 
    saveUninitialized: true,
    cookie: { secure: true, httpOnly: true, maxAge: 30 * 24 * 60 * 60 * 1000 }
}));
app.use(express.static('public'));
app.use('/api/', rateLimit({ windowMs: 15 * 60 * 1000, max: 100 }));

app.get('/ping', (req, res) => res.status(200).send('pong'));

// --- ВАЛИДАЦИЯ TELEGRAM ---
const validateTelegramData = (initData) => {
    if (!initData) return null;
    try {
        const urlParams = new URLSearchParams(initData);
        const hash = urlParams.get('hash');
        urlParams.delete('hash');
        const dataCheckString = Array.from(urlParams.entries()).map(([key, value]) => `${key}=${value}`).sort().join('\n');
        const secretKey = crypto.createHmac('sha256', 'WebAppData').update(process.env.BOT_TOKEN).digest();
        const calculatedHash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
        if (calculatedHash === hash) {
            const user = JSON.parse(urlParams.get('user'));
            return `tg_${user.id}`;
        }
    } catch (e) { console.error('Ошибка TG подписи'); }
    return null;
};

const getUserId = (req) => {
    const initData = req.headers['x-telegram-init-data'] || req.body.initData;
    const tgId = validateTelegramData(initData);
    if (tgId) return tgId;
    const ip = req.ip || req.connection.remoteAddress;
    return `ip_${crypto.createHash('sha256').update(ip + process.env.SESSION_SECRET).digest('hex')}`;
};

// --- ПАРСЕР STEAM (С пасхалкой) ---
const priceCache = new Map();
const CACHE_TTL = 10 * 60 * 1000;

const getGameData = async (query) => {
    const cacheKey = query.toLowerCase();
    
    if (cacheKey === 'gaben') {
        return { id: '999', name: 'Half-Life 3 (Секретная пасхалка)', discount: 100, price: 'Ждите...' };
    }

    if (priceCache.has(cacheKey)) {
        const cached = priceCache.get(cacheKey);
        if (Date.now() - cached.time < CACHE_TTL) return cached.data;
    }
    try {
        const url = `https://store.steampowered.com/search/?term=${encodeURIComponent(query)}`;
        const { data } = await axios.get(url, { headers: { 'Accept-Language': 'ru-RU,ru;q=0.9' } });
        const $ = cheerio.load(data);
        const firstResult = $('.search_result_row').first();
        if (!firstResult.length) return null;

        const result = {
            id: firstResult.attr('data-ds-appid'),
            name: firstResult.find('.title').text().trim(),
            discount: firstResult.find('.discount_pct').text().trim() ? parseInt(firstResult.find('.discount_pct').text().replace(/[^0-9]/g, '')) : 0,
            price: firstResult.find('.discount_final_price').text().trim() || 'Нет в продаже'
        };
        priceCache.set(cacheKey, { data: result, time: Date.now() });
        return result;
    } catch { return null; }
};

const getGlobalDiscounts = async () => {
    try {
        const url = `https://store.steampowered.com/search/?specials=1&sort_by=Discount`;
        const { data } = await axios.get(url, { headers: { 'Accept-Language': 'ru-RU,ru;q=0.9' } });
        const $ = cheerio.load(data);
        const discounts = [];
        $('.search_result_row').slice(0, 10).each((i, el) => {
            const appId = $(el).attr('data-ds-appid');
            const title = $(el).find('.title').text().trim();
            if (appId && title) discounts.push({ id: appId, name: title, discount: parseInt($(el).find('.discount_pct').text().replace(/[^0-9]/g, '')), price: $(el).find('.discount_final_price').text().trim() });
        });
        return discounts;
    } catch { return []; }
};

// --- WEBHOOK ДЛЯ DONATION ALERTS ---
app.post('/api/da-webhook', async (req, res) => {
    try {
        const { username, amount, currency, message } = req.body;
        if (!amount) return res.status(400).send('No data');

        const text = `💰 <b>НОВЫЙ ДОНАТ!</b>\n\n👤 От: <b>${username}</b>\n💵 Сумма: <b>${amount} ${currency}</b>\n💬 Сообщение: <i>${message || 'Без сообщения'}</i>`;
        
        if (process.env.ADMIN_CHAT_ID) {
            await bot.sendMessage(process.env.ADMIN_CHAT_ID, text, { parse_mode: 'HTML' });
        }
        res.status(200).send('OK');
    } catch (error) { res.status(500).send('Error'); }
});

// --- API ---
app.post('/api/add', async (req, res) => {
    const userId = getUserId(req);
    const game = await getGameData(req.body.gameName);
    if (!game) return res.status(404).json({ error: 'Игра не найдена' });
    await pool.query(`INSERT INTO watchlist (user_id, app_id, game_name, last_discount) VALUES ($1, $2, $3, $4) ON CONFLICT (user_id, app_id) DO NOTHING`, [userId, game.id, game.name, game.discount]);
    res.json({ success: true, game });
});

app.get('/api/list', async (req, res) => {
    const userId = getUserId(req);
    const { rows } = await pool.query(`SELECT app_id, game_name FROM watchlist WHERE user_id = $1`, [userId]);
    const result = [];
    for (const row of rows) {
        const game = await getGameData(row.game_name);
        if (game) result.push(game);
    }
    res.json(result);
});

app.get('/api/settings', async (req, res) => {
    const userId = getUserId(req);
    let { rows } = await pool.query(`SELECT * FROM user_settings WHERE user_id = $1`, [userId]);
    if (rows.length === 0) {
        await pool.query(`INSERT INTO user_settings (user_id) VALUES ($1)`, [userId]);
        rows = [{ notify_giveaways: 1, notify_drops: 1, global_feed: 0 }];
    }
    res.json(rows[0]);
});

app.post('/api/settings', async (req, res) => {
    const userId = getUserId(req);
    const { notify_giveaways, notify_drops, global_feed } = req.body;
    await pool.query(`INSERT INTO user_settings (user_id, notify_giveaways, notify_drops, global_feed) VALUES ($1, $2, $3, $4) ON CONFLICT (user_id) DO UPDATE SET notify_giveaways = $2, notify_drops = $3, global_feed = $4`, [userId, notify_giveaways ? 1 : 0, notify_drops ? 1 : 0, global_feed ? 1 : 0]);
    res.json({ success: true });
});

app.get('/api/global', async (req, res) => res.json(await getGlobalDiscounts()));

// --- QR ---
const activeSessions = {};
const keyJobs = {};

app.get('/api/qr', async (req, res) => {
    try {
        const sessionId = crypto.randomUUID();
        let steamSession = new SteamSession.LoginSession();
        const qrUrl = await new Promise((resolve) => {
            steamSession.on('qrChallengeUrl', (url) => resolve(url));
            steamSession.startWithQR();
        });
        const qrImage = await QRCode.toDataURL(qrUrl);
        activeSessions[sessionId] = { steamSession, authenticated: false };
        steamSession.on('authenticated', async () => {
            activeSessions[sessionId].authenticated = true;
            activeSessions[sessionId].refreshToken = steamSession.refreshToken;
            await pool.query(`INSERT INTO users (user_id, steam_id_encrypted) VALUES ($1, $2) ON CONFLICT (user_id) DO UPDATE SET steam_id_encrypted = $2`, [getUserId(req), encrypt(steamSession.steamID.toString())]);
        });
        res.json({ sessionId, qrImage });
    } catch (e) { res.status(500).json({ error: 'Ошибка QR' }); }
});

app.get('/api/qr-status', (req, res) => {
    const session = activeSessions[req.query.sessionId];
    res.json({ authenticated: session ? session.authenticated : false });
});

app.post('/api/redeem', async (req, res) => {
    const { sessionId, keys } = req.body;
    const session = activeSessions[sessionId];
    if (!session || !session.authenticated) return res.status(401).json({ error: 'Сначала отсканируй QR' });
    
    const jobId = crypto.randomUUID();
    keyJobs[jobId] = { status: 'processing', results: [], total: keys.length, current: 0 };
    res.json({ jobId });

    const client = new SteamUser();
    client.logOn({ refreshToken: session.refreshToken });

    client.on('loggedOn', async () => {
        for (let i = 0; i < keys.length; i++) {
            client.gamesRedeemed([keys[i]]);
            const result = await new Promise((resolve) => {
                const timeout = setTimeout(() => resolve('timeout'), 5000);
                client.once('redeemedKey', () => { clearTimeout(timeout); resolve('ok'); });
                client.once('keyRedeemFailed', (k, r) => { clearTimeout(timeout); resolve(r === 13 ? 'invalid' : r === 14 ? 'duplicate' : 'error'); });
            });
            let statusText = result === 'ok' ? '✅ Успех' : result === 'invalid' ? '❌ Недействителен' : result === 'duplicate' ? '⚠️ Уже активирован' : '❓ Ошибка';
            keyJobs[jobId].results.push(`${statusText}: ${keys[i]}`);
            keyJobs[jobId].current = i + 1;
            await new Promise(r => setTimeout(r, 2500));
        }
        keyJobs[jobId].status = 'finished';
        client.logOff();
        delete activeSessions[sessionId];
    });
});

app.get('/api/redeem-status', (req, res) => res.json(keyJobs[req.query.jobId] || { error: 'Задача не найдена' }));

// --- СКРЫТАЯ АДМИН-ПАНЕЛЬ ---
app.get('/api/admin/stats', async (req, res) => {
    const userId = getUserId(req);
    if (userId !== `tg_${process.env.ADMIN_CHAT_ID}`) return res.status(403).json({ error: 'Доступ запрещен' });

    try {
        const totalMem = os.totalmem() / (1024 * 1024);
        const freeMem = os.freemem() / (1024 * 1024);
        const usedMem = (totalMem - freeMem).toFixed(0);
        const cpuLoad = os.loadavg()[0].toFixed(2);
        const uptimeHours = (os.uptime() / 3600).toFixed(1);

        const { rows: usersCount } = await pool.query(`SELECT COUNT(*) FROM user_settings`);
        const { rows: gamesCount } = await pool.query(`SELECT COUNT(*) FROM watchlist`);

        res.json({ memory: `${usedMem} MB / ${totalMem.toFixed(0)} MB`, cpuLoad, uptime: `${uptimeHours} ч.`, users: usersCount[0].count, games: gamesCount[0].count });
    } catch (e) { res.status(500).json({ error: 'Ошибка сбора статистики' }); }
});

// --- ФОН ---
setInterval(async () => {
    const { rows: users } = await pool.query(`SELECT * FROM user_settings`);
    const globalDiscounts = await getGlobalDiscounts();
    
    for (const user of users) {
        if (!user.user_id.startsWith('tg_')) continue;
        const chatId = user.user_id.replace('tg_', '');

        if (user.notify_drops) {
            const { rows: watchlist } = await pool.query(`SELECT * FROM watchlist WHERE user_id = $1`, [user.user_id]);
            for (const item of watchlist) {
                const game = await getGameData(item.game_name);
                if (game && game.discount > item.last_discount) {
                    bot.sendMessage(chatId, `🚨 <b>Скидка на игру!</b>\n\n🎮 ${game.name}\n📉 Скидка: <b>-${game.discount}%</b>\n💰 Цена: <b>${game.price}</b>`, { parse_mode: 'HTML' }).catch(()=>{});
                    await pool.query(`UPDATE watchlist SET last_discount = $1 WHERE user_id = $2 AND app_id = $3`, [game.discount, user.user_id, item.app_id]);
                }
            }
        }
        if (user.global_feed) {
            const top3 = globalDiscounts.slice(0, 3).map(g => `🔥 ${g.name} (-${g.discount}%)`).join('\n');
            bot.sendMessage(chatId, `🌐 <b>Главные скидки Steam:</b>\n\n${top3}`, { parse_mode: 'HTML' }).catch(()=>{});
        }
    }
}, 2 * 60 * 60 * 1000);

app.listen(PORT, () => console.log(`Сервер запущен на порту ${PORT}`));