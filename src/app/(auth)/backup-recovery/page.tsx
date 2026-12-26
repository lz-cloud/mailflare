import Link from "next/link";
import { notFound } from "next/navigation";
import { Button, Input, Label } from "@/design-system";
import { getBackupRecoverySecret } from "@/lib/backups/recovery";
import { getEnv } from "@/lib/cloudflare";
import { getServerTranslator } from "@/lib/i18n/server";
import type { BackupRecoveryPageProps } from "./types";

export const dynamic = "force-dynamic";

export default async function BackupRecoveryPage({ searchParams }: BackupRecoveryPageProps) {
	if (!getBackupRecoverySecret(getEnv())) notFound();
	const { result } = await searchParams;
	const t = await getServerTranslator();

	return (
		<main className="mx-auto max-w-md space-y-4 px-6 py-12">
			<h1 className="text-xl font-semibold text-fg">{t("backups.recovery.title")}</h1>
			{result === "recovered" ? (
				<>
					<p role="status" className="text-fg">{t("backups.recovery.completed")}</p>
					<Button asChild><Link href="/">{t("backups.recovery.returnToSignIn")}</Link></Button>
				</>
			) : (
				<>
					<p className="text-fg-muted">{t("backups.recovery.description")}</p>
					{result === "unavailable" && <p role="alert" className="text-fg">{t("backups.recovery.unavailable")}</p>}
					{result === "failed" && <p role="alert" className="text-fg">{t("backups.recovery.failed")}</p>}
					<form action="/api/backups/recover" method="post" className="space-y-4">
						<div className="space-y-2">
							<Label htmlFor="backup-recovery-secret">{t("backups.recovery.secret")}</Label>
							<Input id="backup-recovery-secret" name="secret" type="password" autoComplete="off" minLength={32} maxLength={256} required />
						</div>
						<Button type="submit">{t("backups.recovery.restoreSafetyCopy")}</Button>
					</form>
				</>
			)}
		</main>
	);
}
