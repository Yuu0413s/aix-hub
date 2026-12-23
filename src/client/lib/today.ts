import { useEffect, useState } from "react";
import { addDays, tokyoDate } from "../../shared/date";

// PC がスリープしている間はタイマーが進まず、午前0時のタイマーだけだと復帰のあとに遅れて動くことがある。
// 復帰から長くても1分で追いつくよう、この間隔でも確かめる
const MAX_CHECK_INTERVAL_MS = 60_000;

function millisecondsUntilTomorrow(now: Date): number {
	const tomorrow = addDays(tokyoDate(now), 1);
	return Date.parse(`${tomorrow}T00:00:00+09:00`) - now.getTime();
}

// 今日の日付（日本時間、YYYY-MM-DD）。画面を開いたまま日付が変わったら、新しい日付で描き直す。
// 描画のたびに tokyoDate(new Date()) を呼ぶだけでは、API から取り直しても応答が前と同じなら描き直されず、前の日付のまま残る
export function useToday(): string {
	const [today, setToday] = useState(() => tokyoDate(new Date()));

	useEffect(() => {
		let timerId: number | undefined;

		// 日付が同じなら state が変わらないため、確かめるたびに描き直されることはない
		function updateToday() {
			const now = new Date();
			setToday(tokyoDate(now));
			window.clearTimeout(timerId);
			timerId = window.setTimeout(
				updateToday,
				Math.min(millisecondsUntilTomorrow(now), MAX_CHECK_INTERVAL_MS),
			);
		}

		// 裏のタブではブラウザがタイマーを遅らせるため、タブに戻ったときにも確かめる
		function handleVisibilityChange() {
			if (document.visibilityState === "visible") {
				updateToday();
			}
		}

		updateToday();
		document.addEventListener("visibilitychange", handleVisibilityChange);
		return () => {
			window.clearTimeout(timerId);
			document.removeEventListener("visibilitychange", handleVisibilityChange);
		};
	}, []);

	return today;
}
