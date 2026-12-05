import type { Metadata } from "next";
import PasswordRecovery from "@/components/password-recovery";

export const metadata: Metadata = {
    title: "Reset password",
    robots: { index: false, follow: false },
    referrer: "no-referrer",
};
export const dynamic = "force-dynamic";

export default function ResetPasswordPage() {
    return <PasswordRecovery mode="reset" />;
}
