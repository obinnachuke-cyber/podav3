r"""Create the first Index folders.

Each folder is one row in the studies table (data.kind = "folder"), so no
database change is needed. Safe to run again: ids are fixed, so a re-run updates
the same folders instead of adding copies.

    python tools\seed_index_folders.py            # asks for the Admin email and password
    python tools\seed_index_folders.py --dry-run  # prints what it would write, signs in to nothing

See INDEX_FOLDERS.md for the format and how to add more.
"""
import argparse, getpass, json, os, re, sys, urllib.request, urllib.error

import truststore; truststore.inject_into_ssl()   # corporate proxy: use the Windows certificate store

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# members: Index entry slugs (an entry's slug is the last part of its /index/<slug> address).
FOLDERS = [
    {"id": "folder_helmut-lang", "title": "Helmut Lang",
     "note": "Four pieces from the late-90s Helmut Lang line: moleskin parka, painter jean, astro jacket, pile bombers.",
     "members": ["kaikkaikaikaiaikai-5", "kaikkaikaikaiaikai-2", "kaikkaikaikaiaikai", "dobbyga"]},
    {"id": "folder_prada-sport", "title": "Prada Sport",
     "note": "Three Prada Sport jackets: gore-tex, leather moto, hooded padded.",
     "members": ["dirthaus", "ririzippers", "ethansemporium"]},
    {"id": "folder_jil-sander", "title": "Jil Sander",
     "note": "Three Jil Sander pieces from the early 00s: mouton boa, zip work jacket, nylon hood zip.",
     "members": ["providence-jp", "grey-archives", "siawaseinterior"]},
    {"id": "folder_layered-tops", "title": "Layered tops",
     "note": "Six pieces built from stacked layers: hoodies, tees and shirts worn as one.",
     "members": ["at-is-at", "at-is-at-2", "at-is-at-3", "at-is-at-6", "numb3r-003", "liemhomme"]},
    {"id": "folder_totes", "title": "Totes and bags",
     "note": "Five bags: waxed and croc-pressed totes, poplin, ripstop and black leather.",
     "members": ["ilovebouche", "ilovebouche-2", "ilovebouche-3", "studio98-ldn", "ordinarypractice-3"]},
]


def config():
    text = open(os.path.join(ROOT, "supabase-config.js"), encoding="utf-8").read()
    return (re.search(r'PODA_SUPABASE_URL\s*=\s*"([^"]+)"', text).group(1).rstrip("/"),
            re.search(r'PODA_SUPABASE_ANON_KEY\s*=\s*"([^"]+)"', text).group(1))


def http(method, url, headers, data=None):
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    url, key = config()

    # Check every member exists, using the public read.
    s, raw = http("GET", f"{url}/rest/v1/studies?select=data", {"apikey": key, "Authorization": f"Bearer {key}"})
    slugs = {r["data"].get("slug") for r in json.loads(raw)}
    for f in FOLDERS:
        missing = [m for m in f["members"] if m not in slugs]
        if missing:
            sys.exit(f'Folder "{f["title"]}" names entries that do not exist: {missing}')
    if args.dry_run:
        print(json.dumps(FOLDERS, indent=2))
        return

    email = input("Admin email: ").strip()
    password = getpass.getpass("Admin password (typing stays invisible, press Enter when done): ")
    s, raw = http("POST", f"{url}/auth/v1/token?grant_type=password", {"apikey": key, "Content-Type": "application/json"},
                  json.dumps({"email": email, "password": password}).encode())
    if s != 200:
        sys.exit(f"Sign-in failed ({s}): {raw[:200]!r}")
    token = json.loads(raw)["access_token"]
    headers = {"apikey": key, "Authorization": f"Bearer {token}", "Content-Type": "application/json",
               "Prefer": "resolution=merge-duplicates,return=minimal"}
    for f in FOLDERS:
        data = {**f, "kind": "folder", "status": "published"}
        s, raw = http("POST", f"{url}/rest/v1/studies?on_conflict=id", headers,
                      json.dumps({"id": f["id"], "data": data}).encode())
        print("saved" if s in (200, 201, 204) else f"FAILED {s} {raw[:160]!r}", f["title"])


if __name__ == "__main__":
    main()
