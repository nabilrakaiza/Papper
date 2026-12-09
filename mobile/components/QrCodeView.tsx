// A QR code drawn with react-native-svg, so the same component works on the
// tablet and in the web build. The matrix comes from the `qrcode` package,
// which is plain JavaScript — no native module.
import { useMemo } from "react";
import Svg, { Path, Rect } from "react-native-svg";
import { create } from "qrcode";

export default function QrCodeView({ value, size = 160 }: { value: string; size?: number }) {
  const { path, cells } = useMemo(() => {
    const { modules } = create(value, { errorCorrectionLevel: "M" });
    const n = modules.size;
    let d = "";
    for (let y = 0; y < n; y++) {
      for (let x = 0; x < n; x++) {
        if (modules.get(y, x)) d += `M${x + 4} ${y + 4}h1v1h-1z`;
      }
    }
    // Four modules of quiet zone each side, as the spec asks.
    return { path: d, cells: n + 8 };
  }, [value]);

  return (
    <Svg width={size} height={size} viewBox={`0 0 ${cells} ${cells}`}>
      <Rect x={0} y={0} width={cells} height={cells} fill="#ffffff" />
      <Path d={path} fill="#000000" />
    </Svg>
  );
}
