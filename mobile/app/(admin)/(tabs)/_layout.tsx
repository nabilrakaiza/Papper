import { Tabs } from "expo-router";
import { Package, TrendingDown, BarChart2, UserCircle, BookText, LayoutDashboard } from "lucide-react-native";
import { useAuth } from "../../../context/AuthContext";

export default function AdminTabLayout() {
  const { profile } = useAuth();
  const isSuperadmin = profile?.role === "superadmin";
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: "#3a7bd5",
        tabBarInactiveTintColor: "#aaa", 
        tabBarStyle: {
          backgroundColor: "#f0f2f7",
          borderTopColor: "rgba(0,0,0,0.06)",
          height: 64,
          paddingBottom: 10,
          paddingTop: 6,
        },
        tabBarLabelStyle: {
          fontFamily: "Nunito_700Bold",
          fontSize: 11,
        },
      }}
    >
      {/* The superadmin's home: a summary of everything, with a way into each
          part. First, and where a superadmin lands (app/_layout.tsx). Admins
          never see it. */}
      <Tabs.Screen
        name="ringkasan"
        options={{
          title: "Ringkasan",
          href: isSuperadmin ? undefined : null,
          tabBarIcon: ({ color, size }) => <LayoutDashboard size={size} color={color} />,
        }}
      />
      <Tabs.Screen
        name="index"
        options={{
          title: "Stok",
          tabBarIcon: ({ color, size }) => <Package size={size} color={color} />,
        }}
      />
      <Tabs.Screen
        name="cogs/index"
        options={{
          title: "HPP",
          tabBarIcon: ({ color, size }) => <TrendingDown size={size} color={color} />,
        }}
      />
      <Tabs.Screen
        name="purchase"
        options={{
          title: "Pembelian",
          tabBarIcon: ({ color, size }) => <BookText size={size} color={color} />,
        }}
      />
      <Tabs.Screen
        name="sales"
        options={{
          title: "Penjualan",
          tabBarIcon: ({ color, size }) => <BarChart2 size={size} color={color} />,
        }}
      />
      <Tabs.Screen
        name="profile"
        options={{
          title: "Profil",
          tabBarIcon: ({ color, size }) => <UserCircle size={size} color={color} />,
        }}
      />

      <Tabs.Screen
        name="cogs/[id]"
        options={{
          href: null, // hides this route from the tab bar entirely
        }}
      />

      {/* Superadmin reports. Hidden from the tab bar — five tabs is already the
          limit of what fits — and reached from a button on the screen each one
          belongs to: Stok for usage, Pembelian for the comparison. */}
      <Tabs.Screen name="stock-usage" options={{ href: null }} />

      {/* Bahan non-stok, reached from Stok, and its monthly check, reached
          from there. */}
      <Tabs.Screen name="non-stock" options={{ href: null }} />
      <Tabs.Screen name="non-stock-check" options={{ href: null }} />
      <Tabs.Screen name="comparison" options={{ href: null }} />

      {/* Per-order drill-down, reached from Penjualan. Admin and superadmin. */}
      <Tabs.Screen name="orders" options={{ href: null }} />

      {/* The PIN override trail, reached from Penjualan alongside the order
          drill-down — cancellations and corrections are both things you go
          looking for while reading the day's takings. */}
      <Tabs.Screen name="overrides" options={{ href: null }} />

      {/* Tables and their QR codes, superadmin only, reached from Profil. */}
      <Tabs.Screen name="tables" options={{ href: null }} />
      {/* The kitchen alarm's minutes, superadmin only, reached from Profil. */}
      <Tabs.Screen name="kitchen-alarm" options={{ href: null }} />
      {/* Members, stamps and the monthly promo, reached from Penjualan. */}
      <Tabs.Screen name="members" options={{ href: null }} />
      {/* Photos and descriptions on the customer page, reached from HPP. */}
      <Tabs.Screen name="menu-details" options={{ href: null }} />
    </Tabs>
  );
}