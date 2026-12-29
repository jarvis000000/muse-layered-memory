/**
 * Backup-restore completeness guard. Restoring writes the read
 * content over the source file, so anything short of the full
 * backup bytes is destructive: a truncated flag, a read error,
 * an unidentified source, or content whose byte length is
 * shorter than the backup's declared size (legacy/poisoned
 * snapshot rows where truncated=false but content is a prefix)
 * must all refuse. Returns the refusal message, or null when
 * the restore may proceed.
 */
export function backupRestoreProblem(
  backup: { sourcePath: string; truncated: boolean; sizeBytes: number },
  read: {
    content: string;
    sizeBytes: number;
    sourcePath: string;
    truncated: boolean;
    error: string;
  },
): string | null {
  if (!backup.sourcePath && !read.sourcePath) {
    return "这个备份来源未识别，不能一键恢复。";
  }
  if (backup.truncated || read.truncated) {
    return "这个备份内容不完整（截断），禁止用截断内容恢复；请让 Muse 在本机从备份目录恢复。";
  }
  if (read.error) return read.error;
  const declared = Math.max(backup.sizeBytes, read.sizeBytes);
  const carried = new TextEncoder().encode(read.content).length;
  if (declared > 0 && carried < declared) {
    return "这个备份读到的内容短于备份大小（不完整），禁止恢复以免覆盖源文件；请同步快照后重试，或让 Muse 在本机恢复。";
  }
  return null;
}
