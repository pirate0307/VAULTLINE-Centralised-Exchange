import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

import  express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import authRoutes from './routes/auth.js';
import balanceRoutes from './routes/balance.js';
import orderRoutes from './routes/order.js'
import publicRoutes from './routes/public.js'
import helpRoutes from './routes/help.js';
import futuresRoutes from './routes/futures.js';
import p2pRoutes from './routes/p2p.js';
import earnRoutes from './routes/earn.js';
import adminRoutes from './routes/admin.js';
import { assertAuthConfigured } from './middleware/auth.js';
import { dbPool } from './config/db.js';
import { redisClient } from './config/redis.js';
import { setupWebSocket } from './websocket.js';
import http from 'http';

//Resolving environment vaiables from project root
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
dotenv.config({path : path.resolve(__dirname,'../../.env')});


const isProduction = process.env.NODE_ENV === 'production';
if (isProduction) {
    assertAuthConfigured();
}

const app = express();
app.set('trust proxy', 1);

const portFromEnvironment = process.env.PORT?.trim();
if (isProduction && !portFromEnvironment) {
    throw new Error("PORT must be provided by the production platform.");
}
const configuredPort = Number(portFromEnvironment || "3000");
if (!Number.isInteger(configuredPort) || configuredPort < 1 || configuredPort > 65535) {
    throw new Error("PORT must be an integer between 1 and 65535.");
}
const portCandidates = isProduction
    ? [configuredPort]
    : [...new Set([
        configuredPort,
        ...Array.from({ length: 11 }, (_, index) => 3000 + index),
    ])];

const frontendOrigins = (process.env.FRONTEND_ORIGINS ?? 'https://cex-v1-monolith.vercel.app')
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);

app.use(cors({ origin: frontendOrigins, credentials: true }));
app.use(cookieParser());
app.use(express.json()); //parses incoming JSON payload

// Mount application routes
app.use('/api/auth', authRoutes);
app.use('/api/balances',balanceRoutes);
app.use('/api/orders',orderRoutes);
app.use('/api/public',publicRoutes)
app.use('/api/help', helpRoutes);
app.use('/api/futures', futuresRoutes);
app.use('/api/p2p', p2pRoutes);
app.use('/api/earn', earnRoutes);
app.use('/api/admin', adminRoutes);

//Health check route
app.get('/health',(req,res)  => {
    res.status(200).json({
        status: "healthy",timestamp:new Date()
    });
})

//wrap express in a native Node HTTP Server
const server = http.createServer(app);

//Attaching websocket listeners
const closeWebSocket = setupWebSocket(server);

function listenOnPort(port: number): Promise<void> {
    return new Promise((resolve, reject) => {
        const onError = (error: NodeJS.ErrnoException) => {
            server.off('listening', onListening);
            reject(error);
        };
        const onListening = () => {
            server.off('error', onError);
            resolve();
        };

        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, '0.0.0.0');
    });
}

function isPortInUse(error: unknown): boolean {
    return (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === 'EADDRINUSE'
    );
}

async function startServer(): Promise<void> {
    for (const port of portCandidates) {
        try {
            await listenOnPort(port);
            console.log(`[HTTP] Gateway listening on http://0.0.0.0:${port}`);
            console.log(`[WS] WebSocket server active on ws://0.0.0.0:${port}`);
            return;
        } catch (error) {
            if (isProduction || !isPortInUse(error)) throw error;
            console.warn(`[HTTP] Port ${port} is already in use; trying another port.`);
        }
    }

    throw new Error(
        `No API port is available in ${portCandidates.join(', ')}.`,
    );
}

let shuttingDown = false;
async function shutdown(signal: NodeJS.Signals): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[HTTP] Received ${signal}, shutting down gracefully...`);

    const forceExitTimer = setTimeout(() => {
        console.error('[HTTP] Graceful shutdown timed out; forcing exit.');
        process.exit(1);
    }, 8000);
    forceExitTimer.unref();

    try {
        await closeWebSocket();
        await new Promise<void>((resolve) => {
            server.close(() => resolve());
        });
        try {
            await redisClient.quit();
        } catch {
            redisClient.disconnect();
        }
        await dbPool.end();
        process.exit(0);
    } catch (error) {
        console.error('[HTTP] Error during graceful shutdown:', error);
        process.exit(1);
    }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

void startServer().catch((error: unknown) => {
    console.error('[HTTP] Gateway failed to start:', error);
    process.exit(1);
});