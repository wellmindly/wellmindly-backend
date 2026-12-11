/** Notification switches used when a user has no NotificationPreference row (see the migration defaults). */
export const PREFERENCE_DEFAULTS = {
  sessionReminders: true,
  talkReplies: true,
  dailyCheckIn: false,
  quizNudges: false,
  dailyReminderTime: '20:00',
  timezone: null as string | null,
  quietHoursStart: '22:00',
  quietHoursEnd: '08:00',
};
