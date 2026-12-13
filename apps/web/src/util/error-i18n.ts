// SPDX-License-Identifier: AGPL-3.0-or-later

export type WebErrorLocale = "en" | "ar";

export function detectWebLocale(): WebErrorLocale {
  if (typeof document !== "undefined" && document.documentElement.lang.toLowerCase().startsWith("ar")) {
    return "ar";
  }
  if (typeof window !== "undefined") {
    try {
      const saved = window.localStorage.getItem("ms-locale");
      if (saved === "ar" || saved === "en") return saved;
    } catch {
      // ignore storage errors
    }
  }
  if (typeof navigator !== "undefined") {
    const langs =
      Array.isArray(navigator.languages) && navigator.languages.length > 0 ? navigator.languages : [navigator.language];
    for (const l of langs) {
      if (typeof l === "string" && l.toLowerCase().startsWith("ar")) {
        return "ar";
      }
    }
  }
  return "en";
}

const ERROR_MESSAGES = {
  en: {
    notFoundPageTitle: "Page Not Found",
    notFoundHeading: "Page not found",
    notFoundBody:
      "The page or resource you are looking for doesn't exist, has been removed, or is temporarily unavailable.",
    goBack: "Go Back",
    returnHome: "Return Home",
    browsePackages: "Browse Packages",
    explore: "Explore",
    editor: "ModelScript Editor",
    unexpectedHeading: "Something unexpected occurred",
    unexpectedBody:
      "An error occurred while rendering this section. You can try refreshing or returning to the home page.",
    tryAgain: "Try Again",
    refreshPage: "Refresh Page",
    goHome: "Go Home",
    technicalDetails: "Technical Details (Dev Mode)",
    viewerErrorSuffix: "Render Error",
    viewerErrorTitle: "Artifact Viewer Render Error",
    viewerErrorFallback: "An unexpected error occurred while rendering this artifact.",
    reloadViewer: "Reload Viewer",
  },
  ar: {
    notFoundPageTitle: "الصفحة غير موجودة",
    notFoundHeading: "الصفحة غير موجودة",
    notFoundBody: "الصفحة أو المورد الذي تبحث عنه غير موجود، أو تم حذفه، أو غير متاح مؤقتاً.",
    goBack: "العودة",
    returnHome: "العودة إلى الرئيسية",
    browsePackages: "تصفح الحزم",
    explore: "استكشف",
    editor: "محرر ModelScript",
    unexpectedHeading: "حدث خطأ غير متوقع",
    unexpectedBody: "حدث خطأ أثناء عرض هذا القسم. يمكنك محاولة إعادة التحميل أو العودة إلى الصفحة الرئيسية.",
    tryAgain: "إعادة المحاولة",
    refreshPage: "تحديث الصفحة",
    goHome: "الذهاب إلى الرئيسية",
    technicalDetails: "التفاصيل التقنية (وضع التطوير)",
    viewerErrorSuffix: "خطأ في العرض",
    viewerErrorTitle: "خطأ في عرض عارض المخرجات",
    viewerErrorFallback: "حدث خطأ غير متوقع أثناء عرض هذا المخرج الهندسي.",
    reloadViewer: "إعادة تحميل العارض",
  },
} as const;

export function getWebErrorMessages() {
  const locale = detectWebLocale();
  return {
    locale,
    isRtl: locale === "ar",
    t: ERROR_MESSAGES[locale],
  };
}
