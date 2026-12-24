// Choose a photo from the tablet or phone and make the two sizes the customer
// page needs. The picture is drawn again from its pixels, which leaves out
// everything else in the file: where and when it was taken, and the camera.
//
// The website has its own version, menuPhoto.web.ts.
import * as ImagePicker from "expo-image-picker";
import { ImageManipulator, ImageRef, SaveFormat } from "expo-image-manipulator";
import { LARGE_MAX_BYTES, LARGE_PX, PhotoError, PreparedPhoto, SMALL_PX } from "./menuPhoto.types";

async function save(image: ImageRef, compress: number) {
  const { uri } = await image.saveAsync({ format: SaveFormat.WEBP, compress });
  const bytes = await fetch(uri).then((r) => r.arrayBuffer());
  return { uri, bytes };
}

/** Null when nothing was chosen. */
export async function pickMenuPhoto(): Promise<PreparedPhoto | null> {
  // The system's own picker: it needs no permission, and lets them crop.
  const picked = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ["images"],
    allowsEditing: true,
    aspect: [1, 1],
    quality: 1,
  });
  const asset = picked.canceled ? null : picked.assets[0];
  if (!asset) return null;

  try {
    const original = await ImageManipulator.manipulate(asset.uri).renderAsync();
    // Some phones ignore the square and hand back the whole picture.
    const side = Math.min(original.width, original.height);
    const large = await ImageManipulator.manipulate(original)
      .crop({
        originX: Math.floor((original.width - side) / 2),
        originY: Math.floor((original.height - side) / 2),
        width: side,
        height: side,
      })
      .resize({ width: Math.min(LARGE_PX, side), height: Math.min(LARGE_PX, side) })
      .renderAsync();
    const small = await ImageManipulator.manipulate(large).resize({ width: SMALL_PX, height: SMALL_PX }).renderAsync();

    let big = await save(large, 0.8);
    if (big.bytes.byteLength > LARGE_MAX_BYTES) big = await save(large, 0.55);
    const list = await save(small, 0.75);
    return { preview: big.uri, ext: "webp", contentType: "image/webp", large: big.bytes, small: list.bytes };
  } catch (e) {
    console.error("Failed to prepare a menu photo:", e);
    throw new PhotoError("Foto ini tidak bisa dibaca. Coba foto lain.");
  }
}
