export type AppEnvironment = "development" | "production";

export const APP_ENVIRONMENT: AppEnvironment = import.meta.env.DEV ? "development" : "production";
export const APP_ENVIRONMENT_LABEL = APP_ENVIRONMENT === "development" ? "开发版" : "生产版";
export const APP_ENVIRONMENT_LABEL_EN = APP_ENVIRONMENT === "development" ? "DEVELOPMENT" : "PRODUCTION";
export const APP_DISPLAY_NAME = `星火内核 · ${APP_ENVIRONMENT_LABEL}`;
export const APP_PAGE_TITLE = `${APP_DISPLAY_NAME} | STARFORGE KERNEL`;
