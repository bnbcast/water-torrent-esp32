"""Generate Android launcher icons (legacy + adaptive) and splash screens
from web/assets/icon.png (the blue-wave logo).

Usage (from web/):
    python scripts/generate-android-icons.py

Requires Pillow. Output goes to android/app/src/main/res/mipmap-* and
android/app/src/main/res/drawable*/splash.png.
"""
from pathlib import Path

from PIL import Image, ImageDraw

WEB = Path(__file__).resolve().parent.parent
ICON_PATH = WEB / "assets" / "icon.png"
RES = WEB / "android" / "app" / "src" / "main" / "res"
WHITE = (255, 255, 255)

LEGACY_SIZES = {
    "mdpi": 48,
    "hdpi": 72,
    "xhdpi": 96,
    "xxhdpi": 144,
    "xxxhdpi": 192,
}
ADAPTIVE_SIZES = {
    "mdpi": 108,
    "hdpi": 162,
    "xhdpi": 216,
    "xxhdpi": 324,
    "xxxhdpi": 432,
}


def load_icon() -> Image.Image:
    img = Image.open(ICON_PATH).convert("RGB")
    if img.width != img.height:
        side = min(img.width, img.height)
        left = (img.width - side) // 2
        top = (img.height - side) // 2
        img = img.crop((left, top, left + side, top + side))
    return img


def round_icon(icon: Image.Image, size: int) -> Image.Image:
    """Square icon masked to a circle (supersampled for smooth edges)."""
    ss = 4
    big = icon.resize((size * ss, size * ss), Image.LANCZOS).convert("RGBA")
    mask = Image.new("L", (size * ss, size * ss), 0)
    ImageDraw.Draw(mask).ellipse((0, 0, size * ss - 1, size * ss - 1), fill=255)
    big.putalpha(mask)
    return big.resize((size, size), Image.LANCZOS)


def adaptive_foreground(icon: Image.Image, size: int) -> Image.Image:
    """Logo scaled inside the 66dp adaptive-icon safe zone on white."""
    # Source logo artwork fills ~71% of the square; at 80% canvas scale the
    # blue circle stays ~62% of 108dp, inside the 66dp safe-zone circle.
    canvas = Image.new("RGB", (size, size), WHITE)
    art = round(size * 0.80)
    offset = (size - art) // 2
    canvas.paste(icon.resize((art, art), Image.LANCZOS), (offset, offset))
    return canvas.convert("RGBA")


def splash_image(icon: Image.Image, width: int, height: int) -> Image.Image:
    canvas = Image.new("RGB", (width, height), WHITE)
    logo = round(min(width, height) * 0.24)
    canvas.paste(icon.resize((logo, logo), Image.LANCZOS), ((width - logo) // 2, (height - logo) // 2))
    return canvas


def save(img: Image.Image, folder: Path, name: str) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    img.save(folder / name)
    print(f"  {folder.relative_to(RES).as_posix()}/{name} ({img.width}x{img.height})")


def main() -> None:
    if not ICON_PATH.exists():
        raise SystemExit(f"Icon source not found: {ICON_PATH}")
    icon = load_icon()
    print(f"Source: {ICON_PATH.relative_to(WEB).as_posix()} ({icon.width}x{icon.height})")

    for density, size in LEGACY_SIZES.items():
        folder = RES / f"mipmap-{density}"
        save(icon.resize((size, size), Image.LANCZOS), folder, "ic_launcher.png")
        save(round_icon(icon, size), folder, "ic_launcher_round.png")

    for density, size in ADAPTIVE_SIZES.items():
        folder = RES / f"mipmap-{density}"
        save(adaptive_foreground(icon, size), folder, "ic_launcher_foreground.png")
        save(Image.new("RGB", (size, size), WHITE), folder, "ic_launcher_background.png")

    for path in sorted(RES.glob("drawable*/splash.png")):
        with Image.open(path) as current:
            width, height = current.size
        save(splash_image(icon, width, height), path.parent, path.name)

    print("Android icons + splash screens generated.")


if __name__ == "__main__":
    main()
