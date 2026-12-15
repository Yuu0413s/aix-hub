// 役割の一覧。DB の enum（worker/db/schema.ts）もここから作る。
// 画面でも使うため、DB のスキーマ側ではなくこちらに置く（画面のコードに Drizzle を取り込まないため）
export const USER_ROLES = ["student", "teacher", "admin"] as const;

export type UserRole = (typeof USER_ROLES)[number];

// 予約できる役割。teacher は予約しない（設計メモ「役割」）
export const RESERVER_ROLES = [
	"student",
	"admin",
] as const satisfies readonly UserRole[];

// ゲストの代理予約ができる役割（Issue #58）。teacher は自分では予約しないが、ログインできない人の枠を代わりに押さえられる
export const GUEST_RESERVER_ROLES = [
	"teacher",
	"admin",
] as const satisfies readonly UserRole[];

// 日別の表に予定（会議など）を入れられる役割（Issue #59）。今は GUEST_RESERVER_ROLES と同じ役割だが意味が別のため分ける
// （ゲストの予約の役割を変えたときに、予定まで変わらないようにするため。RESERVER_ROLES と GUEST_RESERVER_ROLES を分けているのと同じ理由）
export const DAY_EVENT_WRITER_ROLES = [
	"teacher",
	"admin",
] as const satisfies readonly UserRole[];

export const USER_ROLE_LABELS = {
	student: "学生",
	teacher: "先生",
	admin: "管理者",
} as const satisfies Record<UserRole, string>;
