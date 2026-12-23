import { beforeEach, describe, expect, test } from "bun:test";
import { between } from "drizzle-orm";
import { createId } from "../../../src/worker/db/id";
import { seminarDays } from "../../../src/worker/db/schema";
import { createDayEvent } from "../../../src/worker/services/day-event";
import { useTestUsers } from "../../helpers/sign-in";
import { deleteSeminarDaysBetween } from "../../helpers/test-db";

// ほかのテストが使っていない年にする。DAY は開催日の行が無い、Cron が作る4回分より先の金曜（5回目）
const TEST_RANGE = ["2052-03-01", "2052-04-30"] as const;
const DAY = "2052-04-12";
const NOW = new Date("2052-03-13T12:00:00+09:00");

describe("createDayEvent（テスト用 DB）", () => {
	const testUsers = useTestUsers();

	beforeEach(async () => {
		await deleteSeminarDaysBetween(testUsers.db(), TEST_RANGE);
	});

	// API からは存在しない作成者を送れないため、サービスを直接呼んで、最後の INSERT だけを外部キーで失敗させる
	test.each([
		["閉じない", false],
		["閉じる", true],
	])(
		"行の無い日の%s予定の保存に失敗したら、開催日も残らない",
		async (_, isClosingSlots) => {
			await expect(
				createDayEvent(testUsers.db(), {
					date: DAY,
					input: {
						startTime: "13:30",
						endTime: "15:00",
						title: "研究室会議",
						memo: null,
						isClosingSlots,
						cancelReservationIds: [],
					},
					authorId: createId(),
					now: NOW,
				}),
			).rejects.toMatchObject({
				constraint: "dayEvents_authorId_users_id_fk",
			});

			// 枠と予定は開催日の行を参照する（外部キー）ため、開催日が無ければどちらも残っていない
			const days = await testUsers
				.db()
				.select({ date: seminarDays.date })
				.from(seminarDays)
				.where(between(seminarDays.date, ...TEST_RANGE));
			expect(days).toEqual([]);
		},
	);
});
