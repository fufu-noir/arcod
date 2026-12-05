import { authenticateRequest, signLocalUserToken, isAdmin } from '../auth/supabase.js';
import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { config } from '../config.js';
import { checkGenericRouteRateLimit, getClientIP } from '../services/antibot.js';
import { passwordResetRoutes } from './password-reset.js';
import {
    checkSignupPolicy,
    findDbUserByEmail,
    findDbUserById,
    createDbUser,
    updateDbUserLastSignIn,
    updateDbUserDisplayName,
} from '../db/client.js';

const googleJwks = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));

interface CheckEmailBody {
    email?: string;
}

interface LoginBody {
    email?: string;
    password?: string;
}

interface SignupBody {
    email?: string;
    password?: string;
    displayName?: string;
}

interface GoogleAuthBody {
    credential?: string;
    code?: string;
    redirectUri?: string;
}

export async function authRoutes(fastify: FastifyInstance) {
    await fastify.register(passwordResetRoutes);
    /**
     * Rate-limited signup policy check (blocks disposable/malicious emails)
     */
    fastify.post('/auth/signup-policy', async (req: FastifyRequest<{ Body: CheckEmailBody }>, reply: FastifyReply) => {
        const limit = checkGenericRouteRateLimit({
            bucket: 'auth-signup-policy',
            ip: getClientIP(req),
            ipPerMinute: 20,
            ipPerHour: 120,
            autobanIpPerMinute: 80,
        });
        if (!limit.allowed) {
            if (limit.retryAfterSeconds) reply.header('Retry-After', String(limit.retryAfterSeconds));
            return reply.code(limit.statusCode).send({ error: limit.error || 'Too many auth checks' });
        }

        const email = req.body?.email?.trim().toLowerCase();
        if (!email || !email.includes('@')) {
            return reply.code(400).send({ error: 'A valid email is required' });
        }

        const policy = checkSignupPolicy(email, getClientIP(req));
        if (!policy.allowed) {
            return reply.code(403).send({ error: policy.message, code: policy.code, message: policy.message });
        }

        return reply.send({ success: true, allowed: true });
    });

    /**
     * User Login — Self-hosted authentication with bcrypt verification & HS256 JWT
     */
    fastify.post('/auth/login', async (req: FastifyRequest<{ Body: LoginBody }>, reply: FastifyReply) => {
        const limit = checkGenericRouteRateLimit({
            bucket: 'auth-login',
            ip: getClientIP(req),
            ipPerMinute: 15,
            ipPerHour: 100,
            autobanIpPerMinute: 60,
        });
        if (!limit.allowed) {
            if (limit.retryAfterSeconds) reply.header('Retry-After', String(limit.retryAfterSeconds));
            return reply.code(limit.statusCode).send({ error: limit.error || 'Too many login attempts. Please try again later.' });
        }

        const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
        const password = typeof req.body?.password === 'string' ? req.body.password : '';

        if (!email || !email.includes('@') || !password) {
            return reply.code(400).send({ error: 'Email and password are required' });
        }

        const user = findDbUserByEmail(email);

        let passwordValid = false;
        if (user && user.encryptedPassword) {
            try {
                passwordValid = bcrypt.compareSync(password, user.encryptedPassword);
            } catch {
                passwordValid = false;
            }
        }

        if (!user || !passwordValid) {
            // Generic error message to prevent user enumeration
            return reply.code(401).send({ error: 'Invalid email or password' });
        }

        // Update sign-in timestamp
        updateDbUserLastSignIn(user.id);

        // Generate hardened HS256 JWT
        const token = signLocalUserToken({
            id: user.id,
            email: user.email,
            role: user.role,
            displayName: user.displayName || undefined,
            avatarUrl: user.avatarUrl || undefined,
        });

        return reply.send({
            success: true,
            token,
            user: {
                id: user.id,
                email: user.email,
                displayName: user.displayName || user.email.split('@')[0],
                avatarUrl: user.avatarUrl || null,
                role: user.role,
            },
        });
    });

    /**
     * User Registration — Self-hosted account creation with bcrypt hashing
     */
    fastify.post('/auth/signup', async (req: FastifyRequest<{ Body: SignupBody }>, reply: FastifyReply) => {
        const limit = checkGenericRouteRateLimit({
            bucket: 'auth-signup',
            ip: getClientIP(req),
            ipPerMinute: 5,
            ipPerHour: 25,
            autobanIpPerMinute: 30,
        });
        if (!limit.allowed) {
            if (limit.retryAfterSeconds) reply.header('Retry-After', String(limit.retryAfterSeconds));
            return reply.code(limit.statusCode).send({ error: limit.error || 'Too many signup attempts' });
        }

        const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
        const password = typeof req.body?.password === 'string' ? req.body.password : '';

        if (!email || !email.includes('@')) {
            return reply.code(400).send({ error: 'A valid email is required' });
        }

        if (!password || password.length < 8) {
            return reply.code(400).send({ error: 'Password must be at least 8 characters long' });
        }

        if (password.length > 128) {
            return reply.code(400).send({ error: 'Password is too long (maximum 128 characters)' });
        }

        const policy = checkSignupPolicy(email, getClientIP(req));
        if (!policy.allowed) {
            return reply.code(403).send({ error: policy.message, code: policy.code });
        }

        const existing = findDbUserByEmail(email);
        if (existing) {
            return reply.code(409).send({ error: 'An account with this email already exists' });
        }

        const saltRounds = 10;
        const hashedPassword = bcrypt.hashSync(password, saltRounds);
        const id = crypto.randomUUID();
        const displayName = typeof req.body?.displayName === 'string' && req.body.displayName.trim()
            ? req.body.displayName.trim().slice(0, 50)
            : email.split('@')[0];

        const newUser = createDbUser({
            id,
            email,
            encryptedPassword: hashedPassword,
            displayName,
            role: 'user',
            provider: 'email',
            emailVerified: 1,
        });

        const token = signLocalUserToken(newUser);

        return reply.code(201).send({
            success: true,
            token,
            user: {
                id: newUser.id,
                email: newUser.email,
                displayName: newUser.displayName,
                avatarUrl: newUser.avatarUrl || null,
                role: newUser.role,
            },
        });
    });

    /**
     * Authenticated caller profile
     */
    fastify.get('/auth/me', async (req: FastifyRequest, reply: FastifyReply) => {
        const caller = await authenticateRequest(req.headers.authorization || '');
        if (!caller) {
            return reply.code(401).send({ error: 'Authentication required' });
        }

        const dbUser = findDbUserById(caller.uid) || findDbUserByEmail(caller.email);
        const role = (isAdmin(caller) || dbUser?.role === 'admin') ? 'admin' : (dbUser?.role || 'user');

        return reply.send({
            user: {
                id: caller.uid,
                email: caller.email,
                displayName: dbUser?.displayName || caller.email.split('@')[0],
                avatarUrl: dbUser?.avatarUrl || null,
                role,
            },
        });
    });

    /**
     * Google Sign-In — Supports both Google Identity Services (credential) and OAuth2 code exchange
     */
    fastify.post('/auth/google', async (req: FastifyRequest<{ Body: GoogleAuthBody }>, reply: FastifyReply) => {
        const limit = checkGenericRouteRateLimit({
            bucket: 'auth-google',
            ip: getClientIP(req),
            ipPerMinute: 20,
            ipPerHour: 100,
            autobanIpPerMinute: 50,
        });
        if (!limit.allowed) {
            if (limit.retryAfterSeconds) reply.header('Retry-After', String(limit.retryAfterSeconds));
            return reply.code(limit.statusCode).send({ error: limit.error || 'Too many authentication attempts' });
        }

        const credential = typeof req.body?.credential === 'string' ? req.body.credential.trim() : '';
        const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
        const clientId = config.google.clientId || process.env.GOOGLE_CLIENT_ID;
        const clientSecret = config.google.clientSecret || process.env.GOOGLE_CLIENT_SECRET;

        if (!credential && !code) {
            return reply.code(400).send({ error: 'Either Google credential or authorization code is required' });
        }

        let payload: any;

        try {
            if (credential) {
                // Verify Google ID Token (GIS / popup flow)
                const verified = await jwtVerify(credential, googleJwks, {
                    issuer: ['https://accounts.google.com', 'accounts.google.com'],
                    audience: clientId,
                });
                payload = verified.payload;
            } else if (code) {
                // Exchange OAuth Authorization Code
                if (!clientSecret) {
                    fastify.log.error('GOOGLE_CLIENT_SECRET is not configured for authorization code exchange');
                    return reply.code(500).send({ error: 'Google OAuth is not fully configured' });
                }

                const redirectUri = req.body?.redirectUri || 'https://arcod.xyz/api/auth/callback/google';
                const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
                    body: new URLSearchParams({
                        code,
                        client_id: clientId || '',
                        client_secret: clientSecret,
                        redirect_uri: redirectUri,
                        grant_type: 'authorization_code',
                    }),
                });

                if (!tokenRes.ok) {
                    const errText = await tokenRes.text().catch(() => '');
                    fastify.log.warn({ status: tokenRes.status, body: errText }, 'Google token exchange rejected');
                    return reply.code(400).send({ error: 'Failed to exchange authorization code with Google' });
                }

                const tokenData = await tokenRes.json() as { id_token?: string };
                if (!tokenData.id_token) {
                    return reply.code(400).send({ error: 'Google did not return an id_token' });
                }

                const verified = await jwtVerify(tokenData.id_token, googleJwks, {
                    issuer: ['https://accounts.google.com', 'accounts.google.com'],
                    audience: clientId,
                });
                payload = verified.payload;
            }
        } catch (err) {
            fastify.log.warn({ err }, 'Google authentication verification failed');
            return reply.code(401).send({ error: 'Invalid Google authentication token' });
        }

        const email = typeof payload?.email === 'string' ? payload.email.trim().toLowerCase() : '';
        if (!email || !email.includes('@')) {
            return reply.code(400).send({ error: 'Google account is missing a valid email address' });
        }

        const displayName = typeof payload?.name === 'string' && payload.name.trim()
            ? payload.name.trim()
            : email.split('@')[0];
        const avatarUrl = typeof payload?.picture === 'string' ? payload.picture.trim() : null;

        // Check if user already exists in SQLite
        let user = findDbUserByEmail(email);

        if (!user) {
            // Apply signup policy for new registrations
            const policy = checkSignupPolicy(email, getClientIP(req));
            if (!policy.allowed) {
                return reply.code(403).send({ error: policy.message, code: policy.code });
            }

            const id = crypto.randomUUID();
            user = createDbUser({
                id,
                email,
                displayName,
                avatarUrl,
                role: 'user',
                provider: 'google',
                emailVerified: 1,
            });
        } else {
            // Update last sign in timestamp
            updateDbUserLastSignIn(user.id);
        }

        const token = signLocalUserToken(user);

        return reply.send({
            success: true,
            token,
            user: {
                id: user.id,
                email: user.email,
                displayName: user.displayName || displayName,
                avatarUrl: user.avatarUrl || avatarUrl,
                role: user.role,
            },
        });
    });

    /**
     * Check migration / status against local SQLite users table
     */
    fastify.post('/auth/check-migrated', async (req: FastifyRequest<{ Body: CheckEmailBody }>, reply: FastifyReply) => {
        const caller = await authenticateRequest(req.headers.authorization || '');
        if (!caller) return reply.code(401).send({ error: 'Authentication required' });
        if (typeof req.body?.email !== 'string' || req.body.email.trim().toLowerCase() !== caller.email.toLowerCase()) {
            return reply.code(403).send({ error: 'Access denied' });
        }
        const limit = checkGenericRouteRateLimit({
            bucket: 'auth-check-migrated',
            ip: getClientIP(req),
            ipPerMinute: 10,
            ipPerHour: 80,
            autobanIpPerMinute: 60,
        });
        if (!limit.allowed) {
            if (limit.retryAfterSeconds) reply.header('Retry-After', String(limit.retryAfterSeconds));
            return reply.code(limit.statusCode).send({ error: limit.error || 'Too many auth checks' });
        }

        const email = req.body?.email?.trim().toLowerCase();
        if (!email || !email.includes('@')) {
            return reply.code(400).send({ error: 'A valid email is required' });
        }

        const user = findDbUserByEmail(email);
        if (!user) {
            return reply.send({
                userExists: false,
                isMigratedUser: false,
                isConfirmed: false,
            });
        }

        return reply.send({
            userExists: true,
            isMigratedUser: false,
            isConfirmed: user.emailVerified === 1,
        });
    });

    /**
     * Update user profile (e.g. display name)
     */
    fastify.patch('/auth/profile', async (req: FastifyRequest<{ Body: { displayName?: string } }>, reply: FastifyReply) => {
        const caller = await authenticateRequest(req.headers.authorization || '');
        if (!caller) return reply.code(401).send({ error: 'Authentication required' });

        const rawName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim() : '';
        if (!rawName) {
            return reply.code(400).send({ error: 'Display name cannot be empty' });
        }
        const displayName = rawName.slice(0, 50);

        updateDbUserDisplayName(caller.uid, displayName);

        return reply.send({
            success: true,
            user: {
                id: caller.uid,
                email: caller.email,
                displayName,
            },
        });
    });
}
