"use client";
import { createContext, useContext, useEffect, useState } from "react";
import { supabase } from "@/lib/supabase-config";
import { getFreshAuthToken, parseValidLocalJwt } from "@/lib/auth-token";
import type { User as SupabaseUser } from "@supabase/supabase-js";

// User interface used across the app (unchanged contract)
export interface User {
    uid: string;
    email: string | null;
    getIdToken: () => Promise<string>;
    displayName?: string | null;
    photoURL?: string | null;
    isGuest?: boolean;
}

// Guest rate limit info
export interface GuestRateLimitInfo {
    downloadsThisHour: number;
    limit: number;
    remaining: number;
    resetsAt: string;
    isLimited: boolean;
}

// Return type for signInWithEmail to handle migrated users
export interface SignInResult {
    success: boolean;
}

// Return type for checkEmailExists
export type EmailCheckResult = 'exists' | 'not_found' | 'force_reset';

interface AuthContextType {
    user: User | null;
    loading: boolean;
    authError: boolean;
    isGuest: boolean;
    guestRateLimit: GuestRateLimitInfo | null;
    signInWithGoogle: () => Promise<void>;
    signInWithEmail: (email: string, password: string) => Promise<SignInResult>;
    signUpWithEmail: (email: string, password: string) => Promise<void>;
    completeNewPassword: (newPassword: string) => Promise<void>;
    checkEmailExists: (email: string) => Promise<EmailCheckResult>;
    confirmSignUpWithCode: (email: string, code: string) => Promise<void>;
    resendSignUpCode: (email: string) => Promise<void>;
    continueAsGuest: () => void;
    refreshGuestRateLimit: () => Promise<void>;
    logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
    user: null,
    loading: true,
    authError: false,
    isGuest: false,
    guestRateLimit: null,
    signInWithGoogle: async () => { },
    signInWithEmail: async () => ({ success: false }),
    signUpWithEmail: async () => { },
    completeNewPassword: async () => { },
    checkEmailExists: async () => 'not_found',
    confirmSignUpWithCode: async () => { },
    resendSignUpCode: async () => { },
    continueAsGuest: () => { },
    refreshGuestRateLimit: async () => { },
    logout: async () => { },
});

export const useAuth = () => useContext(AuthContext);

function mapSupabaseUser(sbUser: SupabaseUser): User {
    return {
        uid: sbUser.id,
        email: sbUser.email || null,
        getIdToken: async () => {
            return await getFreshAuthToken() || "";
        },
        displayName: sbUser.user_metadata?.full_name || sbUser.email?.split('@')[0] || "User",
        photoURL: sbUser.user_metadata?.avatar_url || null,
        isGuest: false,
    };
}

export const AuthProvider = ({ children }: { children: React.ReactNode }) => {
    const [user, setUser] = useState<User | null>(null);
    const [loading, setLoading] = useState(true);
    const [authError, setAuthError] = useState(false);
    const [guestRateLimit, setGuestRateLimit] = useState<GuestRateLimitInfo | null>(null);

    const isGuest = user?.isGuest === true;

    // Fetch guest rate limit from API
    const fetchGuestRateLimit = async () => {
        try {
            const response = await fetch('/api/v2/guest/rate-limit');
            if (response.ok) {
                const data = await response.json();
                setGuestRateLimit(data);
            }
        } catch (error) {
            console.error('[AUTH] Failed to fetch guest rate limit:', error);
        }
    };

    // Decode a locally stored token without network call
    const tryLocalSession = (): User | null => {
        if (typeof window === 'undefined') return null;
        try {
            const localToken = localStorage.getItem('arcod_auth_token');
            const legacyRaw = localStorage.getItem('sb-fnlghyzwyoklfqyhqlav-auth-token');
            const parsed = parseValidLocalJwt(localToken) || parseValidLocalJwt(legacyRaw);

            if (parsed) {
                const { token, payload } = parsed;
                if (localToken !== token) {
                    try { localStorage.setItem('arcod_auth_token', token); } catch {}
                }
                return {
                    uid: payload.sub,
                    email: payload.email,
                    getIdToken: async () => (await getFreshAuthToken()) || token,
                    displayName: payload.user_metadata?.full_name ?? (payload.email as string).split('@')[0] ?? 'User',
                    photoURL: payload.user_metadata?.avatar_url ?? null,
                    isGuest: false,
                };
            }

            if (localToken || legacyRaw) {
                try {
                    localStorage.removeItem('arcod_auth_token');
                    localStorage.removeItem('sb-fnlghyzwyoklfqyhqlav-auth-token');
                } catch {}
            }
            return null;
        } catch {
            return null;
        }
    };

    useEffect(() => {
        let active = true;

        const initAuth = () => {
            const localUser = tryLocalSession();
            if (localUser) {
                if (active) {
                    setUser(localUser);
                    setAuthError(false);
                    setLoading(false);
                }
                return;
            }

            const storedGuest = typeof window !== 'undefined' ? localStorage.getItem('arcod_guest_session') : null;
            if (storedGuest) {
                if (active) {
                    setUser({
                        uid: 'guest',
                        email: null,
                        getIdToken: async () => "",
                        displayName: "Guest",
                        photoURL: null,
                        isGuest: true,
                    });
                    setAuthError(false);
                    setLoading(false);
                    fetchGuestRateLimit();
                }
                return;
            }

            if (active) {
                setUser(null);
                setAuthError(false);
                setLoading(false);
            }
        };

        initAuth();

        // Listen for storage events (logout in other tabs or token deletion)
        const onStorage = (e: StorageEvent) => {
            if (!active) return;
            if ((e.key === 'arcod_auth_token' || e.key === 'sb-fnlghyzwyoklfqyhqlav-auth-token') && !e.newValue) {
                setUser(null);
                setGuestRateLimit(null);
            }
        };
        window.addEventListener('storage', onStorage);

        return () => {
            active = false;
            window.removeEventListener('storage', onStorage);
        };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Refresh guest rate limit periodically
    useEffect(() => {
        if (!isGuest) return;
        const interval = setInterval(fetchGuestRateLimit, 30000);
        return () => clearInterval(interval);
    }, [isGuest]);

    const signInWithGoogle = async () => {
        try {
            console.log("[AUTH] Starting Google OAuth login");
            if (typeof window !== 'undefined') {
                localStorage.removeItem('arcod_guest_session');
                const clientId = process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID || '1012349904662-ugvkb65ndmi8fcq4r69aaklcngahpoh0.apps.googleusercontent.com';
                const redirectUri = `${window.location.origin}/api/auth/callback/google`;
                const state = Math.random().toString(36).substring(2);
                const googleUrl = `https://accounts.google.com/o/oauth2/v2/auth?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=${encodeURIComponent('openid email profile')}&state=${encodeURIComponent(state)}&prompt=select_account`;
                window.location.href = googleUrl;
            }
        } catch (error) {
            console.error("[AUTH] Google Login error:", error);
            throw new Error("Failed to start Google login. Please try again.");
        }
    };

    const signInWithEmail = async (email: string, password: string): Promise<SignInResult> => {
        try {
            console.log("[AUTH] Starting email login via self-hosted auth");
            if (typeof window !== 'undefined') {
                localStorage.removeItem('arcod_guest_session');
            }
            const response = await fetch('/api/auth/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email, password }),
            });

            const data = await response.json();
            if (!response.ok) {
                const err: any = new Error(data.error || 'Invalid email or password');
                err.code = 'invalid_credentials';
                throw err;
            }

            if (typeof window !== 'undefined') {
                localStorage.setItem('arcod_auth_token', data.token);
                localStorage.setItem('sb-fnlghyzwyoklfqyhqlav-auth-token', JSON.stringify({
                    access_token: data.token,
                    user: data.user,
                }));
            }

            const appUser: User = {
                uid: data.user.id,
                email: data.user.email,
                getIdToken: async () => data.token,
                displayName: data.user.displayName || data.user.email.split('@')[0],
                photoURL: data.user.avatarUrl || null,
                isGuest: false,
            };

            setUser(appUser);
            setGuestRateLimit(null);
            return { success: true };
        } catch (error: any) {
            console.error("[AUTH] Email login error:", error);
            throw error;
        }
    };

    const completeNewPassword = async (newPassword: string) => {
        void newPassword;
    };

    const signUpWithEmail = async (email: string, password: string) => {
        try {
            console.log("[AUTH] Starting email signup via self-hosted auth");
            const response = await fetch('/api/auth/signup', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email, password }),
            });

            const data = await response.json();
            if (!response.ok) {
                throw new Error(data.error || data.message || 'Signup failed');
            }

            if (typeof window !== 'undefined') {
                localStorage.setItem('arcod_auth_token', data.token);
                localStorage.setItem('sb-fnlghyzwyoklfqyhqlav-auth-token', JSON.stringify({
                    access_token: data.token,
                    user: data.user,
                }));
                localStorage.removeItem('arcod_guest_session');
            }

            const appUser: User = {
                uid: data.user.id,
                email: data.user.email,
                getIdToken: async () => data.token,
                displayName: data.user.displayName || data.user.email.split('@')[0],
                photoURL: data.user.avatarUrl || null,
                isGuest: false,
            };

            setUser(appUser);
            setGuestRateLimit(null);
        } catch (error) {
            console.error("[AUTH] Email signup error:", error);
            throw error;
        }
    };

    const confirmSignUpWithCode = async (email: string, code: string) => {
        void email;
        void code;
    };

    const resendSignUpCodeFn = async (email: string) => {
        void email;
    };

    const checkEmailExists = async (email: string): Promise<EmailCheckResult> => {
        void email;
        return 'exists';
    };

    const continueAsGuest = () => {
        console.log("[AUTH] Continuing as guest");
        if (typeof window !== 'undefined') {
            localStorage.setItem('arcod_guest_session', 'true');
        }
        setUser({
            uid: 'guest',
            email: null,
            getIdToken: async () => "",
            displayName: "Guest",
            photoURL: null,
            isGuest: true,
        });
        fetchGuestRateLimit();
    };

    const refreshGuestRateLimit = async () => {
        if (isGuest) await fetchGuestRateLimit();
    };

    const logout = async () => {
        try {
            if (typeof window !== 'undefined') {
                localStorage.removeItem('arcod_auth_token');
                localStorage.removeItem('arcod_guest_session');
                localStorage.removeItem('sb-fnlghyzwyoklfqyhqlav-auth-token');
            }
            setGuestRateLimit(null);
            setUser(null);
        } catch (error) {
            console.error("[AUTH] Logout error:", error);
        }
    };

    return (
        <AuthContext.Provider value={{
            user, loading, authError, isGuest, guestRateLimit,
            signInWithGoogle, signInWithEmail, signUpWithEmail,
            completeNewPassword, checkEmailExists,
            confirmSignUpWithCode,
            resendSignUpCode: resendSignUpCodeFn,
            continueAsGuest, refreshGuestRateLimit, logout,
        }}>
            {children}
        </AuthContext.Provider>
    );
};
