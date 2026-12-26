"""Make poda product photos transparent, in place.

Every inventory photo (table product_images, bucket supplier-media; --shop-only
limits it to pieces in the Shop) that sits on a white backdrop gets its backdrop cut out. The result is a transparent PNG
uploaded to the SAME storage path, so nothing in the database changes. The
original file is saved to ./photo_backup/ first; --restore puts them back.

Run from the project folder:
    set NUMBA_CACHE_DIR=%TEMP%\numba
    python tools\transparent_photos.py --dry-run     # signs in, cuts out, writes previews to photo_preview/, uploads nothing
    python tools\transparent_photos.py               # asks for the Admin email and password, then uploads
    python tools\transparent_photos.py --restore     # puts the backed-up originals back

The password is typed at the prompt and is never saved. The Admin login is what
allows the upload (storage policy "Supplier updates own folder": admins only).
"""
import argparse, getpass, io, json, os, re, sys, urllib.request, urllib.error

# Corporate proxy: trust the Windows certificate store, same as the photo pipeline.
import truststore; truststore.inject_into_ssl()

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
BACKUP = os.path.join(ROOT, "photo_backup")
PREVIEW = os.path.join(ROOT, "photo_preview")
BUCKET = "supplier-media"


def config():
    """Project URL and anon key from supabase-config.js (the anon key is public by design)."""
    text = open(os.path.join(ROOT, "supabase-config.js"), encoding="utf-8").read()
    url = re.search(r'PODA_SUPABASE_URL\s*=\s*"([^"]+)"', text).group(1)
    key = re.search(r'PODA_SUPABASE_ANON_KEY\s*=\s*"([^"]+)"', text).group(1)
    return url.rstrip("/"), key


def http(method, url, headers=None, data=None):
    req = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def sign_in(url, key):
    email = input("Admin email: ").strip()
    password = getpass.getpass("Admin password (typing stays invisible, press Enter when done): ")
    body = json.dumps({"email": email, "password": password}).encode()
    status, raw = http("POST", f"{url}/auth/v1/token?grant_type=password",
                       {"apikey": key, "Content-Type": "application/json"}, body)
    if status != 200:
        sys.exit(f"Sign-in failed ({status}): {raw[:200]!r}")
    return json.loads(raw)["access_token"]


def list_images(url, key, token, shop_only=False):
    """Photo paths of the pieces the Shop shows: placed in a live or scheduled release, accepted,
    available and not hidden (the same rules as the public catalog in _worker.js).
    Default is every product photo (the inventory); the Index and other pages use different tables and are never touched."""
    headers = {"apikey": key, "Authorization": f"Bearer {token or key}"}
    if not shop_only:
        status, raw = http("GET", f"{url}/rest/v1/product_images?select=id,path&order=path&limit=5000", headers)
        if status != 200:
            sys.exit(f"Could not read product_images ({status}): {raw[:200]!r}")
        return json.loads(raw)
    query = ("select=product_id,edits!inner(status),products!inner(id,product_images(id,path))"
             "&edits.status=in.(scheduled,live)&products.state=eq.accepted"
             "&products.is_available=eq.true&products.is_hidden=eq.false&limit=5000")
    status, raw = http("GET", f"{url}/rest/v1/edit_placements?{query}", headers)
    if status != 200:
        sys.exit(f"Could not read the Shop pieces ({status}): {raw[:200]!r}")
    seen, rows = set(), []
    for placement in json.loads(raw):
        product = placement["products"]
        product = product[0] if isinstance(product, list) else product
        for img in product.get("product_images") or []:
            if img["path"] not in seen:
                seen.add(img["path"]); rows.append(img)
    return sorted(rows, key=lambda r: r["path"])


def looks_white_backed(im):
    """True when the four corners and edge midpoints are near-white and opaque: a studio cutout on white.
    Detail and label shots keep their real background, so they fail this and are left alone."""
    px = im.convert("RGBA").load()
    w, h = im.size
    for x, y in [(2, 2), (w - 3, 2), (2, h - 3), (w - 3, h - 3), (w // 2, 2), (w // 2, h - 3), (2, h // 2), (w - 3, h // 2)]:
        r, g, b, a = px[x, y]
        if a < 250 or min(r, g, b) < 238:
            return False
    return True


def cut_out(im):
    """White-backed photo -> RGBA with the backdrop removed (model mask + colour mask, clean edges)."""
    import numpy as np, cv2
    sys.path.insert(0, os.path.join(ROOT, ".claude", "skills", "poda-product-photos", "scripts"))
    import pipeline as P
    from pymatting import estimate_foreground_ml
    rgb = np.array(im.convert("RGB"))
    # "dark" adds a colour mask so dark and saturated garments are never dropped by the model.
    alpha = P.get_alpha(rgb, "dark")
    alpha = cv2.morphologyEx(alpha, cv2.MORPH_CLOSE, np.ones((7, 7), np.uint8))
    # The studio backdrop is pure white (255). Pure-white pockets the model filled in (the gap
    # between jeans legs) are backdrop, not garment. Printed whites sit below 250, so logos and
    # text are safe. A mostly white garment skips this: its own pure-white pixels touch the backdrop.
    garment = rgb[alpha > 128]
    if len(garment) and np.median(garment.mean(1)) < 200:
        pure = (rgb.min(2) >= 251).astype(np.uint8)
        pure = cv2.morphologyEx(pure, cv2.MORPH_OPEN, np.ones((5, 5), np.uint8))
        alpha[cv2.dilate(pure, np.ones((3, 3), np.uint8)) > 0] = 0
    alpha = cv2.GaussianBlur(cv2.erode(alpha, np.ones((3, 3), np.uint8)), (0, 0), 0.9)
    # Recovers the true garment colour at the edge, which removes the white halo.
    fg = np.clip(estimate_foreground_ml(rgb / 255.0, alpha / 255.0) * 255, 0, 255).astype(np.uint8)
    from PIL import Image
    return Image.fromarray(np.dstack([fg, alpha]), "RGBA")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true", help="cut out and write previews only; nothing is uploaded")
    ap.add_argument("--restore", action="store_true", help="upload the backed-up originals again")
    ap.add_argument("--shop-only", action="store_true", help="only pieces currently in the Shop, not the rest of the inventory")
    ap.add_argument("--only", help="only paths containing this text")
    args = ap.parse_args()
    url, key = config()
    from PIL import Image

    if args.restore:
        token = sign_in(url, key)
        for dirpath, _, files in os.walk(BACKUP):
            for f in files:
                full = os.path.join(dirpath, f)
                path = os.path.relpath(full, BACKUP).replace(os.sep, "/")
                data = open(full, "rb").read()
                ctype = "image/png" if data[:4] == b"\x89PNG" else "image/jpeg"
                s, r = http("POST", f"{url}/storage/v1/object/{BUCKET}/{path}",
                            {"apikey": key, "Authorization": f"Bearer {token}", "Content-Type": ctype, "x-upsert": "true"}, data)
                print("restored" if s == 200 else f"FAILED {s} {r[:120]!r}", path)
        return

    token = sign_in(url, key)   # needed even for a dry run: only an admin can list every product photo
    rows = list_images(url, key, token, args.shop_only)
    if args.only:
        rows = [r for r in rows if args.only in r["path"]]
    print(f"{len(rows)} photo(s)")
    os.makedirs(PREVIEW, exist_ok=True)
    done = skipped = failed = 0
    for row in rows:
        path = row["path"]
        s, raw = http("GET", f"{url}/storage/v1/object/public/{BUCKET}/{path}")
        if s != 200:
            print("skip (cannot download)", path); failed += 1; continue
        im = Image.open(io.BytesIO(raw))
        if im.mode == "RGBA" and im.getchannel("A").getextrema()[0] < 250:
            print("skip (already transparent)", path); skipped += 1; continue
        if not looks_white_backed(im):
            print("skip (not on white: detail shot?)", path); skipped += 1; continue
        try:
            out = cut_out(im)
        except Exception as e:
            print("FAILED cut-out", path, e); failed += 1; continue
        buf = io.BytesIO(); out.save(buf, "PNG", optimize=True); png = buf.getvalue()
        # Preview on the site's navy so the edges can be judged before anything is uploaded.
        prev = Image.new("RGBA", out.size, (24, 30, 65, 255)); prev.alpha_composite(out)
        prev.convert("RGB").resize((out.width // 2, out.height // 2)).save(os.path.join(PREVIEW, path.replace("/", "_") + ".jpg"), quality=88)
        if args.dry_run:
            print("cut out (preview only)", path); done += 1; continue
        bk = os.path.join(BACKUP, *path.split("/"))
        os.makedirs(os.path.dirname(bk), exist_ok=True)
        if not os.path.exists(bk):           # never overwrite the first backup
            open(bk, "wb").write(raw)
        s, r = http("POST", f"{url}/storage/v1/object/{BUCKET}/{path}",
                    {"apikey": key, "Authorization": f"Bearer {token}", "Content-Type": "image/png",
                     "Cache-Control": "max-age=300", "x-upsert": "true"}, png)
        if s == 200:
            print("replaced", path); done += 1
        else:
            print(f"FAILED upload {s} {r[:160]!r}", path); failed += 1
    print(f"done {done}, skipped {skipped}, failed {failed}")


if __name__ == "__main__":
    main()
