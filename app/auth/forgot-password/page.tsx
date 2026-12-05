import type { Metadata } from "next";
import PasswordRecovery from "@/components/password-recovery";

export const metadata: Metadata = {
    title: "Forgot password",
    robots: { index: false, follow: false },
    referrer: "no-referrer",
};
export const dynamic = "force-dynamic";

export default function ForgotPasswordPage() {
    return <PasswordRecovery mode="request" />;
}
