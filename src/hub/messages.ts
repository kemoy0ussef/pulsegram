export const MENU_BUTTON_LABELS = {
  status: "📊 الحالة",
  mute: "🔕 كتم",
  unmute: "🔔 إلغاء الكتم",
  leave: "🚪 خروج",
  subscribers: "👥 المشتركين",
  password: "🔑 الباسورد",
} as const;

export const LEGACY_MENU_BUTTON_LABELS = {
  status: "📊 Status",
  mute: "🔕 Mute",
  unmute: "🔔 Unmute",
  leave: "🚪 Leave",
  subscribers: "👥 Subscribers",
  password: "🔑 Password",
} as const;

export const OVERSIZE_DOCUMENT_CAPTION =
  "الرسالة أطول من 4096 حرف، فبعتناها كملف.";

export const START_COMMAND_DESCRIPTION = "افتح القائمة أو سجّل في البوت";

export const INPUT_FIELD_PLACEHOLDER = "اختار أمر من تحت أو ابعت ردك...";

const formatArabicUnit = (
  value: number,
  singular: string,
  dual: string,
  plural3To10: string
): string => {
  if (value === 1) {
    return singular;
  }
  if (value === 2) {
    return dual;
  }
  if (value >= 3 && value <= 10) {
    return `${String(value)} ${plural3To10}`;
  }
  return `${String(value)} ${singular}`;
};

/**
 * Formats a millisecond duration into natural Egyptian Arabic for Telegram messages.
 */
export const formatArabicDuration = (ms: number): string => {
  if (!Number.isFinite(ms) || ms <= 0) {
    return "0 ثانية";
  }

  const rounded = Math.round(ms);
  if (rounded < 1000) {
    return "أقل من ثانية";
  }

  const parts: string[] = [];
  let remaining = rounded;

  const days = Math.floor(remaining / 86_400_000);
  if (days > 0) {
    parts.push(formatArabicUnit(days, "يوم", "يومين", "أيام"));
    remaining %= 86_400_000;
  }

  const hours = Math.floor(remaining / 3_600_000);
  if (hours > 0) {
    parts.push(formatArabicUnit(hours, "ساعة", "ساعتين", "ساعات"));
    remaining %= 3_600_000;
  }

  const minutes = Math.floor(remaining / 60_000);
  if (minutes > 0) {
    parts.push(formatArabicUnit(minutes, "دقيقة", "دقيقتين", "دقايق"));
    remaining %= 60_000;
  }

  const seconds = Math.floor(remaining / 1000);
  if (seconds > 0 || parts.length === 0) {
    parts.push(formatArabicUnit(seconds, "ثانية", "ثانيتين", "ثواني"));
  }

  return parts.join(" و ");
};

export const TG_BUTTONS = {
  refresh: "↻ تحديث",
  cancelAll: "✕ إلغاء الكل",
  unmuteNow: "🔔 إلغاء الكتم دلوقتي",
  confirmLeave: "تأكيد الخروج",
  confirmRemove: "تأكيد المسح",
  cancel: "إلغاء",
  muteDurations: {
    "15m": "15 دقيقة",
    "30m": "30 دقيقة",
    "1h": "ساعة",
    "2h": "ساعتين",
    "8h": "8 ساعات",
    "24h": "24 ساعة",
  },
  historyCount: (n: number, selected: boolean): string =>
    selected ? `• آخر ${String(n)} •` : `آخر ${String(n)}`,
} as const;

export const TG_TOASTS = {
  adminOnly: "للأدمن بس.",
  subscribersRefreshed: "تحديث المشتركين",
  subscriberNotFound: "المشترك مش موجود",
  confirmRemoveSubscriber: (label: string): string => `تأكيد مسح ${label}`,
  removedSubscriber: (label: string): string => `تم مسح ${label}`,
  subscriberAlreadyRemoved: "المشترك اتمسح بالفعل",
  promptAlreadyClosed: "الطلب ده اتقفل خلاص.",
  cancelled: "تم الإلغاء",
  statusRefreshed: "تم تحديث الحالة",
  pendingRefreshed: "تم تحديث الطلبات المعلقة",
  cancelledPrompt: (shortId: string): string => `تم إلغاء ${shortId}`,
  cancelledMultiplePrompts: (count: number): string =>
    `تم إلغاء ${String(count)} طلب`,
  invalidDuration: "المدة مش مظبوطة",
  mutedFor: (duration: string): string => `اتكتم لمدة ${duration}`,
  unmuted: "تم إلغاء الكتم",
  showingHistory: (count: number): string => `عرض آخر ${String(count)}`,
  unregistered: "تم إلغاء التسجيل",
  unrecognizedButton: "الزر ده مش شغال.",
  promptInactive: "الطلب ده مبقاش شغال.",
  selectedOption: (label: string): string => `اخترت: ${label}`,
} as const;

export const TG_PROMPT_FOOTERS = {
  cancelled: "<b>تم الإلغاء</b>",
  cancelledWithIcon: "🚫 <b>تم الإلغاء</b>",
  expiredWithIcon: "⏱️ <b>انتهى الوقت</b>",
  selected: (escapedLabel: string): string => `<b>اخترت:</b> ${escapedLabel}`,
  answered: (escapedText: string): string => `<b>الرد:</b> ${escapedText}`,
  answeredSensitive: "🔒 <b>تم الاستلام (مخفي)</b>",
} as const;

export const TG_MESSAGES = {
  helpHtml: [
    "<b>قائمة Pulsegram</b>",
    "استخدم الأزرار اللي تحت أو اضغط على زر <b>≡ القائمة</b> في أي وقت.",
  ].join("\n"),

  alreadyRegisteredHtml: (): string =>
    `أنت مسجّل بالفعل!\n\n${TG_MESSAGES.helpHtml}`,

  unknownCommandHtml: (escapedCmd: string): string =>
    `الأمر <code>/${escapedCmd}</code> مش معروف. ابعت /help عشان تشوف القائمة.`,

  statusHtml: (params: {
    readonly uptime: string;
    readonly pendingCount: number;
    readonly mutedFor?: string | undefined;
  }): string => {
    const muteNote =
      params.mutedFor === undefined ? "" : `\nمكتوم لمدة ${params.mutedFor}`;
    return `<b>البوت شغال!</b>\nوقت التشغيل: <code>${params.uptime}</code>\nالطلبات المعلقة عندك: <code>${String(params.pendingCount)}</code>${muteNote}`;
  },

  pendingEmptyHtml: "مفيش طلبات معلقة دلوقتي.",
  pendingHeaderHtml: (count: number): string =>
    `<b>الطلبات المعلقة (${String(count)})</b>`,
  pendingNoExpiry: "ملوش وقت انتهاء",
  pendingExpiresIn: (duration: string): string => `ينتهي بعد ${duration}`,

  muteCurrentlyMutedLine: (duration: string): string =>
    `الإشعارات مكتومة حالياً لمدة <b>${duration}</b>.\n`,
  mutePromptLine: "اختار عايز تكتم الإشعارات العادية لمدة قد إيه:",
  invalidDurationHtml: (escapedArg: string): string =>
    `المدة دي مش مظبوطة <code>${escapedArg}</code>. جرب مثلاً <code>30m</code> أو <code>2h</code>.`,
  mutedConfirmationHtml: (duration: string): string =>
    `تم كتم الإشعارات العادية لمدة <b>${duration}</b>. الإشعارات المهمة جداً هتوصلك عادي.`,
  unmutedHtml: "تم إلغاء كتم الإشعارات.",

  historyEmptyHtml: "مفيش رسايل في السجل لسه.",
  historyHeaderHtml: (count: number): string =>
    `<b>آخر الرسايل (${String(count)})</b>`,
  historyMediaPlaceholder: "[ملف]",

  leaveConfirmHtml: [
    "<b>عايز تخرج من البوت؟</b>",
    "هيتم إلغاء تسجيلك وإلغاء كل الطلبات المعلقة عندك.",
  ].join("\n"),
  leaveCancelledHtml: "تمام، لسه مسجّل زي ما أنت.",
  leaveDoneCommandHtml: "تم إلغاء تسجيلك. ابعت /start لو حابب تسجّل تاني.",
  leaveDoneCallbackEditHtml: "تم إلغاء تسجيلك.",
  leaveDoneCallbackFollowUpHtml: "ابعت /start لو حابب تسجّل تاني.",

  adminOnlyHtml: "الأمر ده للأدمن بس.",
  subscribersEmptyHtml: "مفيش مشتركين مسجلين دلوقتي.",
  subscribersHeaderHtml: (count: number): string =>
    `<b>المشتركين (${String(count)})</b>`,
  subscriberNoUsername: "(بدون يوزر)",
  subscriberAdminTag: " <b>[أدمن]</b>",
  subscriberMutedTag: " <i>[مكتوم]</i>",
  subscribersOmittedLine: (count: number): string =>
    `… و${String(count)} تانيين`,
  subscribersOverflowHintHtml:
    "\n\n<i>استخدم /remove &lt;id|@username&gt; عشان تمسح أي مشترك مش ظاهر في الأزرار.</i>",
  removeSubscriberConfirmHtml: (params: {
    readonly userId: number;
    readonly handle: string;
    readonly nameTag: string;
  }): string =>
    [
      "<b>تمسح المشترك ده؟</b>",
      `<code>${String(params.userId)}</code> ${params.handle}${params.nameTag}`,
      "هيتم إلغاء تسجيله بس (مش بلوك)، ويقدر يسجّل تاني في أي وقت بـ /start.",
    ].join("\n"),
  removedByAdminNoticeHtml:
    "الأدمن شالك من البوت. ابعت /start لو حابب تسجّل تاني.",
  removedSubscriberConfirmHtml: (
    userId: number,
    escapedLabel: string
  ): string =>
    `تم مسح المشترك <code>${String(userId)}</code> (${escapedLabel}). يقدر يسجّل تاني في أي وقت بـ /start.`,
  subscriberNotFoundHtml: (escapedTarget: string): string =>
    `مفيش مشترك مسجّل بالبيانات دي <code>${escapedTarget}</code>.`,

  passwordPromptHtml: [
    "<b>تغيير باسورد التسجيل</b>",
    "ابعت الباسورد الجديد في الرسالة الجاية (وهيتمسح أوتوماتيك).",
  ].join("\n"),
  passwordUpdatedEditHtml: [
    "<b>تغيير باسورد التسجيل</b>",
    "تم تحديث الباسورد.",
  ].join("\n"),
  passwordUpdatedMessageHtml:
    "تم تغيير باسورد التسجيل بنجاح. أي مشترك جديد هيحتاج الباسورد الجديد عشان يسجّل.",
  passwordCancelledHtml: "تم إلغاء تغيير الباسورد.",
  passwordExpiredHtml: "انتهى وقت تغيير الباسورد.",
  passwordEmptyHtml:
    "مينفعش الباسورد يكون فاضي. ابعت باسورد جديد أو اضغط إلغاء.",

  cancelAllHtml: (count: number): string =>
    `تم إلغاء <b>${String(count)}</b> طلب معلق.`,
  cancelNotFoundHtml: (escapedTarget: string): string =>
    `مفيش طلب معلق بالرقم ده <code>${escapedTarget}</code>.`,
  cancelSingleHtml: (escapedShortId: string): string =>
    `تم إلغاء الطلب <code>${escapedShortId}</code>.`,

  registrationWelcomeHtml: "أهلاً بيك! ابعت باسورد التسجيل عشان تشترك في البوت.",
  registrationInvalidPasswordHtml: "الباسورد غلط، جرب تاني.",
  registrationLockoutHtml: (duration: string): string =>
    `جربت باسورد غلط كتير. استنى ${duration} وبعدين ابعت /start تاني.`,
  registrationSuccessHtml: (userId: number): string =>
    `تم تسجيلك بنجاح! رقم حسابك هو <code>${String(userId)}</code>.\n\n${TG_MESSAGES.helpHtml}`,

  ambiguousPromptsHtml: (count: number): string =>
    `<b>في ${String(count)} طلبات مستنيين ردك.</b> اضغط على زر من الأزرار أو اعمل ريبلاي مباشر على الرسالة اللي عايز ترد عليها (أو ابعت /pending).`,
} as const;
