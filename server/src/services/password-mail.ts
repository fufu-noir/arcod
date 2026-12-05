import nodemailer from 'nodemailer';

export interface PasswordMailer {
    origin: string;
    send: (email: string, resetUrl: string) => Promise<void>;
    close?: () => void;
}

/** Configuration comes exclusively from the operator, never Host/Origin headers. */
export function createPasswordMailer(env: NodeJS.ProcessEnv = process.env): PasswordMailer | null {
    if (env.PASSWORD_RESET_ENABLED !== 'true') return null;
    try {
        const origin = new URL(env.PASSWORD_RESET_ORIGIN || '');
        const port = Number(env.SMTP_PORT || '587');
        if (origin.protocol !== 'https:' || origin.username || origin.password ||
            origin.pathname !== '/' || origin.search || origin.hash ||
            !env.SMTP_HOST || !env.SMTP_USER || !env.SMTP_PASS ||
            !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(env.SMTP_FROM || '') ||
            ![465, 587].includes(port)) return null;

        const transporter = nodemailer.createTransport({
            host: env.SMTP_HOST,
            port,
            secure: port === 465,
            requireTLS: true,
            auth: { user: env.SMTP_USER, pass: env.SMTP_PASS },
            tls: { minVersion: 'TLSv1.2', rejectUnauthorized: true },
            connectionTimeout: 10_000,
            greetingTimeout: 10_000,
            socketTimeout: 15_000,
            disableFileAccess: true,
            disableUrlAccess: true,
            logger: false,
            debug: false,
        });
        return {
            origin: origin.origin,
            async send(email, resetUrl) {
                const result = await transporter.sendMail({
                    from: { name: 'Arcod', address: env.SMTP_FROM! },
                    to: { address: email, name: '' },
                    subject: 'Reset your Arcod password',
                    text: `A password reset was requested for your Arcod account.\n\nChoose a new password:\n${resetUrl}\n\nThis link expires in 30 minutes and can only be used once. Your library will not be changed.\n\nIf you did not request this, ignore this email. Your password has not changed.\n`,
                });
                if (!result.accepted?.length) throw new Error('Mail was not accepted');
            },
            close: () => transporter.close(),
        };
    } catch {
        return null;
    }
}
