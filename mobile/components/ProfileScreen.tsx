import {
  View,
  Text,
  TouchableOpacity,
  ActivityIndicator,
  ScrollView,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { useAuth } from "../context/AuthContext";
import { router } from "expo-router";
import { User, Mail, Shield, LogOut, QrCode, BellRing, ShieldCheck } from "lucide-react-native";
import { TWO_STEP_ROLES } from "../types/profile";
import AlarmSettings from "./AlarmSettings";
import PushSettings from "./PushSettings";

export default function ProfileScreen() {
  // Read straight from AuthContext rather than re-querying profiles.
  //
  // The old fetch destructured only `{ data }` and ignored the error, so a
  // failed query produced role "-", which fell through the roleLabel ternary to
  // "Kasir" — an admin was shown, confidently, as a cashier on their own
  // profile. It also had `if (!session) return` ahead of setLoading(false) and
  // no catch, so either a null session or a thrown request left the tab
  // spinning for good.
  //
  // AuthContext already fetched and validated this exact row at sign-in, so the
  // request was redundant to begin with; dropping it removes the wrong label,
  // the stuck spinner and a duplicate round-trip in one go.
  const { session, profile, loading, signOut, twoStepOn, startTwoStepSetup } = useAuth();

  const roleLabel =
    profile?.role === "admin"
      ? "Admin"
      : profile?.role === "superadmin"
      ? "Superadmin"
      : profile?.role === "cashier"
      ? "Kasir"
      : profile?.role === "owner"
      ? "Owner"
      : "-";

  const roleColor =
    profile?.role === "admin" || profile?.role === "superadmin"
      ? "bg-blue-100 text-blue-600"
      : profile?.role === "cashier"
      ? "bg-green-100 text-green-600"
      : "bg-gray-100 text-gray-500";

  return (
    <SafeAreaView className="flex-1 bg-gray-100">
      {/* Header */}
      <View className="px-5 pt-4 pb-3">
        <Text className="text-2xl font-black text-gray-900">Profil</Text>
      </View>

      {loading ? (
        <View className="flex-1 items-center justify-center">
          <ActivityIndicator size="large" color="#3a7bd5" />
        </View>
      ) : (
        <ScrollView contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 16, paddingBottom: 32 }}>
          {/* Avatar */}
          <View className="items-center mb-6">
            <View className="w-20 h-20 rounded-full bg-gray-900 items-center justify-center mb-3">
              <User size={36} color="white" />
            </View>
            <View className={`px-3 py-1 rounded-xl ${roleColor}`}>
              <Text className="text-xs font-extrabold">{roleLabel}</Text>
            </View>
          </View>

          {/* Info card */}
          <View className="bg-yellow-100 rounded-3xl px-5 py-5 shadow-sm mb-4">
            {/* Email */}
            <View className="flex-row items-center gap-3 py-3 border-b border-yellow-200">
              <View className="w-8 h-8 rounded-xl bg-white/70 items-center justify-center">
                <Mail size={16} color="#555" />
              </View>
              <View>
                <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest">
                  Email
                </Text>
                <Text className="text-sm font-bold text-gray-800">
                  {session?.user.email ?? "-"}
                </Text>
              </View>
            </View>

            {/* Role */}
            <View className="flex-row items-center gap-3 py-3">
              <View className="w-8 h-8 rounded-xl bg-white/70 items-center justify-center">
                <Shield size={16} color="#555" />
              </View>
              <View>
                <Text className="text-[10px] font-extrabold text-gray-400 uppercase tracking-widest">
                  Peran
                </Text>
                <Text className="text-sm font-bold text-gray-800">{roleLabel}</Text>
              </View>
            </View>
          </View>

          {/* Two-step verification: optional, offered to superadmin and owner.
              Once on, the database asks for the code at sign-in and every 30
              days (docs/security.md#two-step-verification). */}
          {profile && TWO_STEP_ROLES.includes(profile.role) && (
            twoStepOn ? (
              <View className="w-full bg-green-50 rounded-2xl py-3 px-4 mb-3 flex-row items-center gap-2">
                <ShieldCheck size={18} color="#16a34a" />
                <Text className="text-sm font-extrabold text-green-700 flex-1">Verifikasi dua langkah aktif</Text>
              </View>
            ) : (
              <TouchableOpacity
                onPress={startTwoStepSetup}
                className="w-full bg-white rounded-2xl py-4 mb-3 flex-row items-center justify-center gap-2"
              >
                <ShieldCheck size={18} color="#3a7bd5" />
                <Text className="text-sm font-extrabold text-blue-600">Aktifkan verifikasi dua langkah</Text>
              </TouchableOpacity>
            )
          )}

          {/* Tables and their QR codes live in the admin tree, so only a
              superadmin (who is always there) gets the way in. */}
          {profile?.role === "superadmin" && (
            <TouchableOpacity
              onPress={() => router.push("/(admin)/(tabs)/tables")}
              className="w-full bg-white rounded-2xl py-4 mb-3 flex-row items-center justify-center gap-2"
            >
              <QrCode size={18} color="#3a7bd5" />
              <Text className="text-sm font-extrabold text-blue-600">Meja & QR pesanan</Text>
            </TouchableOpacity>
          )}
          {profile?.role === "superadmin" && (
            <TouchableOpacity
              onPress={() => router.push("/(admin)/(tabs)/kitchen-alarm")}
              className="w-full bg-white rounded-2xl py-4 mb-3 flex-row items-center justify-center gap-2"
            >
              <BellRing size={18} color="#3a7bd5" />
              <Text className="text-sm font-extrabold text-blue-600">Alarm dapur</Text>
            </TouchableOpacity>
          )}

          {profile?.role === "cashier" && <PushSettings />}
          {profile?.role === "cashier" && <AlarmSettings role="cashier" />}

          {/* Sign out */}
          <TouchableOpacity
            onPress={signOut}
            className="w-full bg-red-50 border-2 border-red-100 rounded-2xl py-4 flex-row items-center justify-center gap-2"
          >
            <LogOut size={18} color="#ef4444" />
            <Text className="text-sm font-extrabold text-red-500">Keluar</Text>
          </TouchableOpacity>
        </ScrollView>
      )}
    </SafeAreaView>
  );
}
