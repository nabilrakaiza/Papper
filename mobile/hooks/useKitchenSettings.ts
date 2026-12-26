// The superadmin's kitchen settings (kitchen_settings): the kitchen system on
// or off, the slow-line alarm on or off, and its minutes for weekdays and
// weekends. Fetched on start, every minute, and
// on returning to the foreground; each fetch is handed to lib/kitchenStatus so
// the colours and the sound follow it. See
// supabase/migrations/20261212100100_kitchen_alarm_settings.sql.
import { useCallback, useEffect, useState } from "react";
import { AppState } from "react-native";
import { supabase } from "../lib/supabase";
import { setAlarmRule } from "../lib/kitchenStatus";
import { KitchenSettings, SLOW_LINE_MINUTES } from "../types/tables";

const REFRESH_MS = 60_000;

export const DEFAULT_KITCHEN_SETTINGS: KitchenSettings = {
  kitchenEnabled: true,
  alarmEnabled: true,
  weekdayMinutes: SLOW_LINE_MINUTES,
  weekendMinutes: SLOW_LINE_MINUTES,
  tableCheck: null,
};

export function useKitchenSettings() {
  const [settings, setSettings] = useState<KitchenSettings | null>(null);
  const [error, setError] = useState<string | null>(null);

  const fetchSettings = useCallback(async () => {
    try {
      const { data, error } = await supabase
        .from("kitchen_settings")
        // Every column, so a database without the newer ones still answers.
        .select("*")
        .maybeSingle();
      // A failed fetch keeps whatever rule is already in force rather than
      // dropping back to the defaults mid-shift.
      if (error || !data) return;
      const next: KitchenSettings = {
        kitchenEnabled: data.kitchen_enabled ?? true,
        alarmEnabled: data.alarm_enabled,
        weekdayMinutes: data.weekday_minutes,
        weekendMinutes: data.weekend_minutes,
        tableCheck:
          data.table_check_minutes == null
            ? null
            : { enabled: data.table_check_enabled, minutes: data.table_check_minutes },
      };
      setAlarmRule({
        kitchenEnabled: next.kitchenEnabled,
        enabled: next.alarmEnabled,
        weekdayMinutes: next.weekdayMinutes,
        weekendMinutes: next.weekendMinutes,
      });
      setSettings(next);
    } catch (e) {
      console.warn("Failed to fetch kitchen settings:", e);
    }
  }, []);

  useEffect(() => {
    fetchSettings();
    const interval = setInterval(fetchSettings, REFRESH_MS);
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") fetchSettings();
    });
    return () => {
      clearInterval(interval);
      appState.remove();
    };
  }, [fetchSettings]);

  /** Superadmin only; the database refuses anyone else. */
  const saveKitchenEnabled = useCallback(
    async (enabled: boolean): Promise<{ error: string | null }> => {
      setError(null);
      const { error } = await supabase.rpc("set_kitchen_enabled", { p_enabled: enabled });
      if (error) {
        const message = "Gagal menyimpan pengaturan dapur. Periksa koneksi Anda.";
        setError(message);
        return { error: message };
      }
      await fetchSettings();
      return { error: null };
    },
    [fetchSettings]
  );

  /** Superadmin only; the database refuses anyone else. */
  const save = useCallback(
    async (next: Omit<KitchenSettings, "kitchenEnabled" | "tableCheck">): Promise<{ error: string | null }> => {
      setError(null);
      const { error } = await supabase.rpc("update_kitchen_settings", {
        p_alarm_enabled: next.alarmEnabled,
        p_weekday_minutes: next.weekdayMinutes,
        p_weekend_minutes: next.weekendMinutes,
      });
      if (error) {
        const message = "Gagal menyimpan pengaturan alarm. Periksa koneksi Anda.";
        setError(message);
        return { error: message };
      }
      await fetchSettings();
      return { error: null };
    },
    [fetchSettings]
  );

  /** Superadmin only; the database refuses anyone else. */
  const saveTableCheck = useCallback(
    async (next: { enabled: boolean; minutes: number }): Promise<{ error: string | null }> => {
      setError(null);
      const { error } = await supabase.rpc("update_table_check_settings", {
        p_enabled: next.enabled,
        p_minutes: next.minutes,
      });
      if (error) {
        const message = "Gagal menyimpan alarm cek meja. Periksa koneksi Anda.";
        setError(message);
        return { error: message };
      }
      await fetchSettings();
      return { error: null };
    },
    [fetchSettings]
  );

  return { settings, error, save, saveKitchenEnabled, saveTableCheck, refetch: fetchSettings };
}
