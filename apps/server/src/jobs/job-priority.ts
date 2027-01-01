/** 前台任务类型：主人实时交互与系统关键维护不受休眠/后台交互抢占影响。 */
export const FOREGROUND_JOB_TYPES = new Set([
  'channel.reply',
  'channel.deliver',
  'channel.private_tool',
  'feedback.apply',
  'deletion.propagate',
  'data.export',
  'privacy.export_cleanup',
  'media.cleanup',
  'scheduler.tick',
  'event.process',
]);

export function isForegroundJobType(jobType: string): boolean {
  return FOREGROUND_JOB_TYPES.has(jobType);
}
