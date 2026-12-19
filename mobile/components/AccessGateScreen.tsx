// What a signed-in account sees before it reaches its screens, when the
// database would not serve it yet (see AccessGate in context/AuthContext.tsx):
//
//   inactive     a new account nobody has promoted
//   mfa_verify   two-step verification is on and this session needs the code
//   mfa_recheck  the same screen, when the last code is over 30 days old
//   mfa_enroll   the optional setup, opened by the user from Profil or the
//                owner's sidebar; "Nanti saja" goes back
//
// Two-step is Supabase's TOTP: any authenticator app (Google Authenticator,
// Microsoft Authenticator, 1Password) on the user's phone. The database checks
// the result itself — app_role() refuses an aal1 session of an enrolled
// account — so these screens are the way through, not the lock.
import { useEffect, useState } from "react";
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  ActivityIndicator,
  ScrollView,
  Platform,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { ShieldCheck, Clock } from "lucide-react-native";
import { supabase } from "../lib/supabase";
import { isConnectionError, NO_CONNECTION } from "../lib/errors";
import { AccessGate, useAuth } from "../context/AuthContext";
import { TWO_STEP_RECHECK_DAYS } from "../types/profile";
import QrCodeView from "./QrCodeView";

const CODE_LENGTH = 6;

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <SafeAreaView className="flex-1 bg-gray-100">
      <ScrollView
        contentContainerStyle={{ flexGrow: 1, justifyContent: "center", paddingHorizontal: 32, paddingVertical: 24 }}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
      >
        <View className="w-full max-w-sm self-center">{children}</View>
      </ScrollView>
    </SafeAreaView>
  );
}

function SignOutButton() {
  const { signOut } = useAuth();
  return (
    <TouchableOpacity
      onPress={signOut}
      className="w-full border-2 border-gray-200 rounded-2xl py-3 items-center mt-3"
    >
      <Text className="text-sm font-extrabold text-gray-500">Keluar</Text>
    </TouchableOpacity>
  );
}

function CodeInput({
  value,
  onChange,
  onSubmit,
}: {
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
}) {
  return (
    <TextInput
      className="w-full bg-white border-2 border-gray-100 rounded-xl px-4 py-3 font-black text-2xl text-gray-900 text-center tracking-[8px] mb-2"
      placeholder="000000"
      placeholderTextColor="#ddd"
      value={value}
      onChangeText={(t) => onChange(t.replace(/\D/g, "").slice(0, CODE_LENGTH))}
      keyboardType="number-pad"
      autoComplete="one-time-code"
      textContentType="oneTimeCode"
      maxLength={CODE_LENGTH}
      autoFocus
      onSubmitEditing={onSubmit}
      returnKeyType="go"
    />
  );
}

function errorText(e: { message?: string } | null | undefined, fallback: string): string {
  if (!e) return fallback;
  if (isConnectionError(e)) return NO_CONNECTION;
  const msg = (e.message ?? "").toLowerCase();
  if (msg.includes("invalid") || msg.includes("expired") || msg.includes("code")) {
    return "Kode salah atau sudah kedaluwarsa. Lihat kode terbaru di aplikasi autentikator.";
  }
  return fallback;
}

// ---------------------------------------------------------------------------

function InactiveAccount() {
  const { retryProfile } = useAuth();
  return (
    <Shell>
      <View className="items-center mb-6">
        <Clock size={40} color="#9ca3af" />
      </View>
      <Text className="text-xl font-black text-gray-900 text-center mb-2">Akun belum aktif</Text>
      <Text className="text-sm font-bold text-gray-500 text-center mb-6">
        Akun ini belum diberi akses. Hubungi superadmin untuk mengaktifkannya, lalu ketuk
        Periksa lagi.
      </Text>
      <TouchableOpacity onPress={retryProfile} className="w-full bg-blue-500 rounded-2xl py-4 items-center">
        <Text className="text-sm font-extrabold text-white">Periksa lagi</Text>
      </TouchableOpacity>
      <SignOutButton />
    </Shell>
  );
}

// ---------------------------------------------------------------------------

function VerifyTwoStep({ recheck = false }: { recheck?: boolean }) {
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async () => {
    if (code.length !== CODE_LENGTH || busy) return;
    setBusy(true);
    setError("");

    const { data: factors, error: listError } = await supabase.auth.mfa.listFactors();
    const factor = factors?.totp?.[0];
    if (listError || !factor) {
      setBusy(false);
      setError(errorText(listError, "Verifikasi dua langkah tidak ditemukan. Hubungi superadmin."));
      return;
    }

    // On success the session is replaced with an aal2 one; AuthContext sees the
    // new token, re-checks, and this screen goes away on its own.
    const { error: verifyError } = await supabase.auth.mfa.challengeAndVerify({ factorId: factor.id, code });
    setBusy(false);
    if (verifyError) {
      setCode("");
      setError(errorText(verifyError, "Gagal memeriksa kode. Silakan coba lagi."));
    }
  };

  return (
    <Shell>
      <View className="items-center mb-6">
        <ShieldCheck size={40} color="#22c55e" />
      </View>
      <Text className="text-xl font-black text-gray-900 text-center mb-2">Verifikasi dua langkah</Text>
      <Text className="text-sm font-bold text-gray-500 text-center mb-6">
        {recheck
          ? `Demi keamanan, masukkan kode verifikasi lagi (setiap ${TWO_STEP_RECHECK_DAYS} hari). Buka aplikasi autentikator di HP Anda dan masukkan 6 angka untuk Papper.`
          : "Buka aplikasi autentikator di HP Anda dan masukkan 6 angka untuk Papper."}
      </Text>

      <View className="bg-yellow-100 rounded-3xl px-6 py-6">
        <CodeInput value={code} onChange={setCode} onSubmit={submit} />
        {!!error && <Text className="text-xs font-bold text-red-500 mb-2">{error}</Text>}
        <TouchableOpacity
          onPress={submit}
          disabled={busy || code.length !== CODE_LENGTH}
          className={`rounded-2xl py-4 items-center mt-2 ${code.length === CODE_LENGTH ? "bg-green-500" : "bg-gray-300"}`}
        >
          {busy ? <ActivityIndicator color="white" /> : <Text className="text-sm font-extrabold text-white">Lanjut</Text>}
        </TouchableOpacity>
      </View>

      <Text className="text-xs font-bold text-gray-400 text-center mt-5">
        HP hilang atau aplikasi autentikator terhapus? Minta superadmin menghapus verifikasi dua
        langkah akun ini di Supabase, lalu atur ulang.
      </Text>
      <SignOutButton />
    </Shell>
  );
}

// ---------------------------------------------------------------------------

type Enrolment = { factorId: string; uri: string; secret: string };

function EnrolTwoStep() {
  const { cancelTwoStepSetup } = useAuth();
  const [enrolment, setEnrolment] = useState<Enrolment | null>(null);
  const [starting, setStarting] = useState(true);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;

    (async () => {
      setStarting(true);
      setError("");

      // An earlier enrolment that was never confirmed (the screen closed
      // half-way) would clash with a new one; it protects nothing, so clear it.
      const { data: factors, error: listError } = await supabase.auth.mfa.listFactors();
      if (cancelled) return;
      if (listError) {
        setStarting(false);
        setError(errorText(listError, "Gagal menyiapkan verifikasi dua langkah."));
        return;
      }
      for (const f of factors?.all ?? []) {
        if (f.status !== "verified") await supabase.auth.mfa.unenroll({ factorId: f.id });
      }

      const { data, error: enrolError } = await supabase.auth.mfa.enroll({
        factorType: "totp",
        friendlyName: `Papper ${new Date().toISOString().slice(0, 16)}`,
        issuer: "Papper",
      });
      if (cancelled) return;
      setStarting(false);
      if (enrolError || !data) {
        setError(errorText(enrolError, "Gagal menyiapkan verifikasi dua langkah."));
        return;
      }
      setEnrolment({ factorId: data.id, uri: data.totp.uri, secret: data.totp.secret });
    })();

    return () => {
      cancelled = true;
    };
  }, [attempt]);

  const submit = async () => {
    if (!enrolment || code.length !== CODE_LENGTH || busy) return;
    setBusy(true);
    setError("");
    // Confirms the factor and upgrades this session to aal2 in one step. From
    // here on, this account needs the code at every new sign-in.
    const { error: verifyError } = await supabase.auth.mfa.challengeAndVerify({
      factorId: enrolment.factorId,
      code,
    });
    setBusy(false);
    if (verifyError) {
      setCode("");
      setError(errorText(verifyError, "Gagal memeriksa kode. Silakan coba lagi."));
    }
  };

  // Four-character groups, easier to type by hand than one long string.
  const groupedSecret = enrolment?.secret.replace(/(.{4})/g, "$1 ").trim() ?? "";

  return (
    <Shell>
      <View className="items-center mb-4">
        <ShieldCheck size={40} color="#3a7bd5" />
      </View>
      <Text className="text-xl font-black text-gray-900 text-center mb-2">Aktifkan verifikasi dua langkah</Text>
      <Text className="text-sm font-bold text-gray-500 text-center mb-5">
        Tidak wajib. Jika diaktifkan, akun ini perlu kode dari HP setiap kali masuk dan setiap{" "}
        {TWO_STEP_RECHECK_DAYS} hari, supaya kata sandi saja tidak cukup untuk membukanya.
      </Text>

      <View className="bg-white rounded-3xl px-6 py-6">
        <Text className="text-xs font-extrabold text-gray-700 mb-1">1. Pasang aplikasi autentikator di HP</Text>
        <Text className="text-xs font-bold text-gray-400 mb-4">
          Misalnya Google Authenticator atau Microsoft Authenticator.
        </Text>

        <Text className="text-xs font-extrabold text-gray-700 mb-3">
          2. Di aplikasi itu, tambah akun dan pindai kode ini
        </Text>
        <View className="items-center mb-3">
          {starting ? (
            <View style={{ width: 180, height: 180 }} className="items-center justify-center">
              <ActivityIndicator color="#3a7bd5" />
            </View>
          ) : enrolment ? (
            <QrCodeView value={enrolment.uri} size={180} />
          ) : (
            <TouchableOpacity onPress={() => setAttempt((n) => n + 1)} className="bg-blue-500 rounded-xl px-4 py-2">
              <Text className="text-xs font-extrabold text-white">Coba lagi</Text>
            </TouchableOpacity>
          )}
        </View>
        {enrolment && (
          <Text selectable className="text-[11px] font-bold text-gray-400 text-center mb-4">
            Tidak bisa memindai? Masukkan kode ini:{"\n"}
            <Text className="text-gray-700 font-extrabold">{groupedSecret}</Text>
          </Text>
        )}

        <Text className="text-xs font-extrabold text-gray-700 mb-2">3. Masukkan 6 angka yang muncul</Text>
        <CodeInput value={code} onChange={setCode} onSubmit={submit} />
        {!!error && <Text className="text-xs font-bold text-red-500 mb-2">{error}</Text>}
        <TouchableOpacity
          onPress={submit}
          disabled={!enrolment || busy || code.length !== CODE_LENGTH}
          className={`rounded-2xl py-4 items-center mt-2 ${
            enrolment && code.length === CODE_LENGTH ? "bg-green-500" : "bg-gray-300"
          }`}
        >
          {busy ? <ActivityIndicator color="white" /> : <Text className="text-sm font-extrabold text-white">Aktifkan</Text>}
        </TouchableOpacity>
      </View>

      {Platform.OS !== "web" && (
        <Text className="text-xs font-bold text-gray-400 text-center mt-4">
          Pindai dengan HP Anda sendiri, bukan tablet kasir ini.
        </Text>
      )}
      <TouchableOpacity
        onPress={cancelTwoStepSetup}
        className="w-full border-2 border-gray-200 rounded-2xl py-3 items-center mt-3"
      >
        <Text className="text-sm font-extrabold text-gray-500">Nanti saja</Text>
      </TouchableOpacity>
    </Shell>
  );
}

export default function AccessGateScreen({ gate }: { gate: AccessGate }) {
  if (gate === "inactive") return <InactiveAccount />;
  if (gate === "mfa_verify") return <VerifyTwoStep />;
  if (gate === "mfa_recheck") return <VerifyTwoStep recheck />;
  return <EnrolTwoStep />;
}
