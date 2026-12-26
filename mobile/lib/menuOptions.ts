// The sauces, syrups and toppings customers pick on the QR page, each with its
// own Habis switch. Shared between dishes: one Mushroom for every steak. See
// docs/database.md#menu-options.
import { useCallback, useEffect, useRef, useState } from "react";
import { AppState } from "react-native";
import { supabase } from "./supabase";
import { isConnectionError, NO_CONNECTION } from "./errors";

export type MenuOption = { id: string; group_name: string; name: string; available: boolean };

/** Which screen is listening; a realtime channel name can only be used once. */
let channelNumber = 0;

/**
 * `options` is null until they have loaded once. A later failed refresh keeps
 * the last list, since a switch reports its own failure.
 */
export function useMenuOptions() {
  const [options, setOptions] = useState<MenuOption[] | null>(null);
  const [failed, setFailed] = useState(false);
  // Only the newest read may land, and none while a switch is being saved: it
  // could show that switch where it was before.
  const seq = useRef(0);
  const saving = useRef(0);

  const refresh = useCallback(async () => {
    const mine = ++seq.current;
    const { data, error } = await supabase
      .from("menu_options")
      .select("id, group_name, name, available")
      .order("sort");
    if (mine !== seq.current || saving.current > 0) return;
    if (error) console.error("Failed to load menu options:", error.message);
    else setOptions(data);
    setFailed(!!error);
  }, []);

  useEffect(() => {
    refresh();
    // Its own channel, so a problem here cannot stop the orders from updating.
    const channel = supabase
      .channel(`menu-options-${++channelNumber}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "menu_options" }, refresh)
      .subscribe();
    const appState = AppState.addEventListener("change", (state) => {
      if (state === "active") refresh();
    });
    return () => {
      appState.remove();
      supabase.removeChannel(channel);
    };
  }, [refresh]);

  const setAvailable = async (option: MenuOption, available: boolean): Promise<{ error: string | null }> => {
    const show = (value: boolean) =>
      setOptions((prev) => prev && prev.map((o) => (o.id === option.id ? { ...o, available: value } : o)));

    seq.current++;
    saving.current++;
    show(available);
    const { data, error } = await supabase.rpc("set_menu_option_available", {
      p_id: option.id,
      p_available: available,
    });
    saving.current--;
    refresh();
    if (error || !data?.ok) {
      console.error("Failed to switch a menu option:", error?.message ?? data?.reason);
      show(option.available);
      return {
        error: `Gagal mengubah ketersediaan ${option.name}. ${
          error && isConnectionError(error) ? NO_CONNECTION : "Silakan coba lagi."
        }`,
      };
    }
    return { error: null };
  };

  return { options, failed, refresh, setAvailable };
}
