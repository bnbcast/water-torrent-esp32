"""Generate Android launcher icons (legacy + adaptive) from the droplet logo.

Usage (from web/):
    python scripts/generate-android-icons.py

Requires Pillow. Output goes to android/app/src/main/res/mipmap-*.
"""
from pathlib import Path

from PIL import Image, ImageDraw

BASE = 1024
SS = 4  # supersampling factor for smooth edges
TOP = (74, 168, 255)
BOTTOM = (0, 122, 255)

RES = Path(__file__).resolve().parent.parent / "android" / "app" / "src" / "main" / "res"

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


def gradient(size: int) -> Image.Image:
    img = Image.new("RGB", (size, size))
    draw = ImageDraw.Draw(img)
    for y in range(size):
        t = y / max(size - 1, 1)
        color = tuple(int(TOP[i] + (BOTTOM[i] - TOP[i]) * t) for i in range(3))
        draw.line([(0, y), (size, y)], fill=color)
    return img.convert("RGBA")


def droplet(size: int, scale: float = 1.0, center: float = 0.5) -> Image.Image:
    """White droplet on transparent background, supersampled."""
    s = size * SS
    img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    draw = ImageDraw.Draw(img)

    def pt(x: float, y: float):
        # Point in 0..1 icon space -> pixel space, scaled around the centre.
        px = center + (x - center) * scale
        py = center + (y - center) * scale
        return px * s, py * s

    # Smooth teardrop: Catmull-Rom spline through control points (closed loop).
    control = [
        (0.50, 0.14),
        (0.57, 0.32),
        (0.70, 0.52),
        (0.75, 0.69),
        (0.68, 0.84),
        (0.50, 0.92),
        (0.32, 0.84),
        (0.25, 0.69),
        (0.30, 0.52),
        (0.43, 0.32),
    ]
    pts = []
    n = len(control)
    steps = 16
    for i in range(n):
        p0 = control[(i - 1) % n]
        p1 = control[i]
        p2 = control[(i + 1) % n]
        p3 = control[(i + 2) % n]
        for j in range(steps):
            t = j / steps
            t2 = t * t
            t3 = t2 * t
            x = 0.5 * (
                2 * p1[0]
                + (-p0[0] + p2[0]) * t
                + (2 * p0[0] - 5 * p1[0] + 4 * p2[0] - p3[0]) * t2
                + (-p0[0] + 3 * p1[0] - 3 * p2[0] + p3[0]) * t3
            )
            y = 0.5 * (
                2 * p1[1]
                + (-p0[1] + p2[1]) * t
                + (2 * p0[1] - 5 * p1[1] + 4 * p2[1] - p3[1]) * t2
                + (-p0[1] + 3 * p1[1] - 3 * p2[1] + p3[1]) * t3
            )
            pts.append(pt(x, y))
    draw.polygon(pts, fill=(255, 255, 255, 255))
    return img.resize((size, size), Image.LANCZOS)


def save(img: Image.Image, folder: Path, name: str) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    img.save(folder / name)
    print(f"  {folder.name}/{name} ({img.width}x{img.height})")


def main() -> None:
    full = gradient(BASE * SS).resize((BASE, BASE), Image.LANCZOS)
    drop_full = droplet(BASE)
    legacy = Image.alpha_composite(full, drop_full)

    # Adaptive foreground: droplet at 62% scale (safe zone), transparent bg.
    foreground = droplet(BASE, scale=0.62)
    background = full

    for density, size in LEGACY_SIZES.items():
        folder = RES / f"mipmap-{density}"
        icon = legacy.resize((size, size), Image.LANCZOS)
        save(icon, folder, "ic_launcher.png")
        save(icon, folder, "ic_launcher_round.png")
    for density, size in ADAPTIVE_SIZES.items():
        folder = RES / f"mipmap-{density}"
        save(foreground.resize((size, size), Image.LANCZOS), folder, "ic_launcher_foreground.png")
        save(background.resize((size, size), Image.LANCZOS), folder, "ic_launcher_background.png")
    print("Android icons generated.")


if __name__ == "__main__":
    main()
