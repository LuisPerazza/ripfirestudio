from __future__ import annotations

import base64
import hashlib
import hmac
import logging
from html import escape as html_escape
import json
import os
import re
import secrets
import shutil
import sqlite3
import struct
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
import zlib
from pathlib import Path
from typing import Any

from dotenv import load_dotenv
from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles
from PIL import Image
from pydantic import BaseModel
from starlette.background import BackgroundTask

BASE = Path(__file__).resolve().parent
load_dotenv(BASE / ".env")

# Depois do .env: DATABASE_URL e SUPABASE_* podem vir dele.
import cloud_storage  # noqa: E402
import dbcompat  # noqa: E402
from dbcompat import IS_PG, db  # noqa: E402
from password_rules import password_problem  # noqa: E402

# O limite padrão do Pillow (~179 Mpx) recusava chapas de DTF acima de
# ~2,2 m, e sem a medida da chapa o pedido não tem preço. Aqui só lemos o
# cabeçalho das imagens (image_info), nunca decodificamos os pixels. O Pillow
# só recusa acima do dobro deste valor (800 Mpx), bem acima do maior canvas
# que o navegador gera (~6.900 × 32.767 px ≈ 226 Mpx).
Image.MAX_IMAGE_PIXELS = 400_000_000

def load_config() -> dict[str, Any]:
    """config.json da pasta do projeto. No Render ele não vai pro GitHub
    (tem as senhas): sobe como "Secret File", que o Render coloca em
    /etc/secrets/config.json. CONFIG_JSON (o conteúdo inteiro numa variável
    de ambiente) ou CONFIG_PATH também valem."""
    raw = os.getenv("CONFIG_JSON", "").strip()
    if raw:
        return json.loads(raw)
    for candidate in (os.getenv("CONFIG_PATH", ""), BASE / "config.json", "/etc/secrets/config.json"):
        if candidate and Path(candidate).is_file():
            return json.loads(Path(candidate).read_text(encoding="utf-8"))
    sys.exit("config.json não encontrado. Copie o config.example.json para config.json "
             "(no Render: Environment > Secret Files > config.json).")


CONFIG = load_config()
DB_PATH = BASE / "data" / "studio.db"
dbcompat.configure_sqlite(DB_PATH)
# Supabase Storage (None no PC): ver cloud_storage.py.
STORE = cloud_storage.from_env(BASE)
ARTWORKS_DIR = BASE / "media" / "artworks"
GENERATED_DIR = BASE / "media" / "generated"
MOCKUPS_DIR = BASE / "media" / "mockups"
ORDERS_DIR = BASE / "orders"
SOMENTE_DTF_DIR = BASE / "SomenteDTFs"
# Cópias reduzidas das artes digitais (miniaturas e a versão de trabalho das
# premium). Fica em data/, fora de /media: nada aqui é servido direto.
DIGITAL_CACHE_DIR = BASE / "data" / "digital_cache"
# Originais da biblioteca de artes digitais: só saem pela rota com login.
LIBRARY_DIR = BASE / "data" / "digital_library"
# Os dois lados fixos da biblioteca (o id é também o acesso das pastas de dentro).
LIBRARY_SIDES = {"free": "Artes Grátis", "premium": "Artes Premium"}

_production_drop = Path(CONFIG.get("production_drop_folder", "./PRODUCAO_PAGA"))
PRODUCTION_DROP = (
    _production_drop if _production_drop.is_absolute() else (BASE / _production_drop).resolve()
)
if STORE:
    # No servidor a pasta de produção do config (ex.: D:\PEDIDOS_DTF_PAGOS)
    # não existe: quem leva os pedidos pagos pra ela é o sync_producao.py,
    # rodando no PC da produção.
    PRODUCTION_DROP = BASE / "PRODUCAO_PAGA"

# Backups automáticos do banco (ver "Backup dos dados" mais abaixo).
BACKUP_CFG: dict[str, Any] = CONFIG.get("backup") or {}
_backup_dir = Path(BACKUP_CFG.get("folder") or "./backups")
BACKUP_DIR = _backup_dir if _backup_dir.is_absolute() else (BASE / _backup_dir).resolve()

for p in (DB_PATH.parent, BACKUP_DIR, ARTWORKS_DIR, GENERATED_DIR, MOCKUPS_DIR, ORDERS_DIR, SOMENTE_DTF_DIR, PRODUCTION_DROP, DIGITAL_CACHE_DIR, LIBRARY_DIR):
    p.mkdir(parents=True, exist_ok=True)


# ---------- Arquivos no Supabase Storage ----------
# Sem STORE (no PC) estas funções só olham o disco. Com STORE (no Render),
# o que é gravado também sobe pro Storage, e o que sumiu do disco (deploy
# novo, reinício) é baixado de volta quando alguém precisa.
def cloud_put(*paths: Path):
    if STORE:
        for p in paths:
            STORE.upload(p)


def cloud_put_dir(folder: Path):
    if STORE and folder.is_dir():
        STORE.upload_dir(folder)


_download_locks: dict[str, threading.Lock] = {}
_download_locks_guard = threading.Lock()


def cloud_get(path: Path | str) -> bool:
    """True se o arquivo está no disco (baixando do Storage se precisar)."""
    path = Path(path)
    if path.is_file():
        return True
    if not STORE:
        return False
    # Dois pedidos do mesmo arquivo ao mesmo tempo: um baixa, o outro espera
    # (antes os dois escreviam o mesmo .baixando e um deles dava erro 500).
    with _download_locks_guard:
        lock = _download_locks.setdefault(str(path), threading.Lock())
    with lock:
        if path.is_file():
            return True
        try:
            return STORE.download(path)
        except (cloud_storage.StorageError, ValueError) as exc:
            print(f"[storage] {exc}")
            return False


def cloud_get_dir(folder: Path | str):
    if STORE and folder:
        try:
            STORE.download_dir(Path(folder))
        except (cloud_storage.StorageError, ValueError) as exc:
            print(f"[storage] {exc}")


def cloud_delete(*paths: Path | str):
    if STORE:
        try:
            STORE.delete(*paths)
        except (cloud_storage.StorageError, ValueError) as exc:
            print(f"[storage] não apagou {paths}: {exc}")


def cloud_delete_dir(folder: Path | str):
    if STORE and folder:
        try:
            STORE.delete_dir(Path(folder))
        except (cloud_storage.StorageError, ValueError) as exc:
            print(f"[storage] não apagou {folder}: {exc}")


def init_db():
    if IS_PG:
        with db() as con:
            dbcompat.init_pg_schema(con)
            seed_library_sides(con)
            relocate_paths(con)
        return
    with db() as con:
        con.executescript("""
        PRAGMA journal_mode=WAL;

        CREATE TABLE IF NOT EXISTS artworks (
            id TEXT PRIMARY KEY,
            created_at REAL NOT NULL,
            name TEXT NOT NULL,
            category TEXT NOT NULL,
            file_path TEXT NOT NULL,
            preview_url TEXT NOT NULL,
            digital_price REAL NOT NULL DEFAULT 0,
            can_customize INTEGER NOT NULL DEFAULT 1,
            can_sell_digital INTEGER NOT NULL DEFAULT 1,
            active INTEGER NOT NULL DEFAULT 1,
            origin TEXT NOT NULL DEFAULT 'ADMIN'
        );

        CREATE TABLE IF NOT EXISTS orders (
            id TEXT PRIMARY KEY,
            order_number TEXT UNIQUE NOT NULL,
            created_at REAL NOT NULL,
            customer_name TEXT NOT NULL,
            customer_email TEXT,
            customer_whatsapp TEXT,
            sale_type TEXT NOT NULL,
            status TEXT NOT NULL,
            payment_status TEXT NOT NULL DEFAULT 'PENDING',
            total REAL NOT NULL,
            folder_path TEXT NOT NULL,
            production_drop_path TEXT,
            data_json TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS shirt_mockups (
            id TEXT PRIMARY KEY,
            created_at REAL NOT NULL,
            model_id TEXT NOT NULL,
            color TEXT NOT NULL,
            side TEXT NOT NULL DEFAULT 'FRONT',
            file_path TEXT NOT NULL,
            preview_url TEXT NOT NULL,
            print_x REAL NOT NULL DEFAULT 30,
            print_y REAL NOT NULL DEFAULT 28,
            print_w REAL NOT NULL DEFAULT 40,
            print_h REAL NOT NULL DEFAULT 45
        );

        CREATE TABLE IF NOT EXISTS customers (
            id TEXT PRIMARY KEY,
            created_at REAL NOT NULL,
            email TEXT UNIQUE NOT NULL,
            password_hash TEXT,
            full_name TEXT NOT NULL,
            phone TEXT NOT NULL DEFAULT '',
            cep TEXT NOT NULL DEFAULT '',
            address_number TEXT NOT NULL DEFAULT '',
            document TEXT NOT NULL DEFAULT '',
            google_sub TEXT UNIQUE
        );

        CREATE TABLE IF NOT EXISTS customer_sessions (
            token TEXT PRIMARY KEY,
            customer_id TEXT NOT NULL,
            created_at REAL NOT NULL
        );

        CREATE TABLE IF NOT EXISTS library_categories (
            id TEXT PRIMARY KEY,
            created_at REAL NOT NULL,
            name TEXT NOT NULL,
            parent_id TEXT,
            access TEXT NOT NULL DEFAULT 'free'
        );

        CREATE TABLE IF NOT EXISTS library_arts (
            id TEXT PRIMARY KEY,
            created_at REAL NOT NULL,
            category_id TEXT NOT NULL,
            name TEXT NOT NULL,
            file_path TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS page_hits (
            day TEXT NOT NULL,
            page TEXT NOT NULL,
            hits INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (day, page)
        );

        CREATE TABLE IF NOT EXISTS privacy_requests (
            id TEXT PRIMARY KEY,
            protocol TEXT UNIQUE NOT NULL,
            created_at REAL NOT NULL,
            customer_id TEXT,
            name TEXT NOT NULL,
            email TEXT NOT NULL,
            document TEXT NOT NULL DEFAULT '',
            kind TEXT NOT NULL,
            message TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'ABERTO',
            answered_at REAL
        );

        CREATE TABLE IF NOT EXISTS digital_downloads (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            created_at REAL NOT NULL,
            customer_id TEXT NOT NULL,
            art_id TEXT NOT NULL,
            art_name TEXT NOT NULL
        );
        """)

        customer_cols = {r["name"] for r in con.execute("PRAGMA table_info(customers)").fetchall()}
        if "google_sub" not in customer_cols:
            # Bancos criados antes do login com Google tinham password_hash e os
            # dados de endereço como NOT NULL sem default. SQLite não permite
            # relaxar uma constraint em coluna existente, então recriamos a
            # tabela preservando os dados já cadastrados.
            con.executescript("""
            ALTER TABLE customers RENAME TO customers_old;
            CREATE TABLE customers (
                id TEXT PRIMARY KEY,
                created_at REAL NOT NULL,
                email TEXT UNIQUE NOT NULL,
                password_hash TEXT,
                full_name TEXT NOT NULL,
                phone TEXT NOT NULL DEFAULT '',
                cep TEXT NOT NULL DEFAULT '',
                address_number TEXT NOT NULL DEFAULT '',
                document TEXT NOT NULL DEFAULT '',
                google_sub TEXT UNIQUE
            );
            INSERT INTO customers (id,created_at,email,password_hash,full_name,phone,cep,address_number,document)
                SELECT id,created_at,email,password_hash,full_name,phone,cep,address_number,document FROM customers_old;
            DROP TABLE customers_old;
            """)
        customer_cols = {r["name"] for r in con.execute("PRAGMA table_info(customers)").fetchall()}
        if "premium_until" not in customer_cols:
            # Fim do acesso premium (timestamp); 0 = nunca assinou.
            con.execute("ALTER TABLE customers ADD COLUMN premium_until REAL NOT NULL DEFAULT 0")
        if "terms_accepted_at" not in customer_cols:
            # Quando aceitou Termos e Política (LGPD: a loja precisa provar o aceite).
            # 0 = conta de antes desse registro.
            con.execute("ALTER TABLE customers ADD COLUMN terms_accepted_at REAL NOT NULL DEFAULT 0")
        if "nickname" not in customer_cols:
            # Perfil: como quer ser chamado, Instagram, endereço completo e a foto
            # (avatar_at = quando a foto foi enviada; 0 = sem foto).
            for col in ("nickname", "instagram", "street", "district", "city", "state", "complement"):
                con.execute(f"ALTER TABLE customers ADD COLUMN {col} TEXT NOT NULL DEFAULT ''")
            con.execute("ALTER TABLE customers ADD COLUMN avatar_at REAL NOT NULL DEFAULT 0")
        if "cart_reminded_at" not in customer_cols:
            # Lembrete de carrinho: quando saiu o último e-mail e se o cliente pediu pra parar.
            con.execute("ALTER TABLE customers ADD COLUMN cart_reminded_at REAL NOT NULL DEFAULT 0")
            con.execute("ALTER TABLE customers ADD COLUMN cart_mail_off INTEGER NOT NULL DEFAULT 0")
        if "internal" not in customer_cols:
            # Conta interna (produção da Ripfire): pedidos aprovados sem cobrança (payment_ref INTERNO).
            con.execute("ALTER TABLE customers ADD COLUMN internal INTEGER NOT NULL DEFAULT 0")
        if "vip" not in customer_cols:
            # Cliente VIP: preço próprio do metro (Têxtil e UV). 0 = usa o preço normal.
            con.execute("ALTER TABLE customers ADD COLUMN vip INTEGER NOT NULL DEFAULT 0")
            con.execute("ALTER TABLE customers ADD COLUMN vip_dtf_price REAL NOT NULL DEFAULT 0")
            con.execute("ALTER TABLE customers ADD COLUMN vip_uv_price REAL NOT NULL DEFAULT 0")
        if "username" not in customer_cols:
            # Nome de usuário para entrar sem e-mail (contas internas, ex.: ProducaoRF).
            con.execute("ALTER TABLE customers ADD COLUMN username TEXT NOT NULL DEFAULT ''")

        cols ={r["name"] for r in con.execute("PRAGMA table_info(orders)").fetchall()}
        if "payment_status" not in cols:
            con.execute("ALTER TABLE orders ADD COLUMN payment_status TEXT NOT NULL DEFAULT 'PENDING'")
        if "production_drop_path" not in cols:
            con.execute("ALTER TABLE orders ADD COLUMN production_drop_path TEXT")
        if "customer_id" not in cols:
            # Pedidos antigos ficam sem dono e entram em "Minha conta" pelo e-mail.
            con.execute("ALTER TABLE orders ADD COLUMN customer_id TEXT")
        if "payment_ref" not in cols:
            # Id do pagamento no Mercado Pago: é por ele que se acha a venda no painel de lá.
            con.execute("ALTER TABLE orders ADD COLUMN payment_ref TEXT")
        if "stage" not in cols:
            # Etapa da produção que o Admin acompanha (ver ORDER_STAGES).
            con.execute("ALTER TABLE orders ADD COLUMN stage TEXT NOT NULL DEFAULT ''")
            con.execute("ALTER TABLE orders ADD COLUMN stage_at REAL NOT NULL DEFAULT 0")
        if "stage_by" not in cols:
            # Quem da equipe mudou a etapa por último (o operador que pegou o pedido).
            con.execute("ALTER TABLE orders ADD COLUMN stage_by TEXT NOT NULL DEFAULT ''")
        if "cancel_by" not in cols:
            # Quem cancelou (cliente ou usuário da equipe), quando e por quê.
            con.execute("ALTER TABLE orders ADD COLUMN cancel_by TEXT NOT NULL DEFAULT ''")
            con.execute("ALTER TABLE orders ADD COLUMN cancel_at REAL NOT NULL DEFAULT 0")
            con.execute("ALTER TABLE orders ADD COLUMN cancel_reason TEXT NOT NULL DEFAULT ''")
        if "paid_at" not in cols:
            # Quando o pagamento foi aprovado (0 = pedido de antes desse registro ou não pago).
            con.execute("ALTER TABLE orders ADD COLUMN paid_at REAL NOT NULL DEFAULT 0")
        if "files_purged_at" not in cols:
            # Quando as artes grandes saíram do Storage (0 = ainda estão lá).
            con.execute("ALTER TABLE orders ADD COLUMN files_purged_at REAL NOT NULL DEFAULT 0")
        if "customer_hidden" not in cols:
            # O cliente apagou do histórico dele um pedido cancelado que teve pagamento
            # (a loja continua vendo; o não pago some de vez).
            con.execute("ALTER TABLE orders ADD COLUMN customer_hidden INTEGER NOT NULL DEFAULT 0")
        if "payment_method" not in cols:
            # pix, boleto ou cartao (vem do Mercado Pago): define a taxa no custo.
            con.execute("ALTER TABLE orders ADD COLUMN payment_method TEXT NOT NULL DEFAULT ''")
        if "wa_notified_at" not in cols:
            # Quando a equipe mandou o "recebemos seu pedido" pelo WhatsApp, e quem mandou.
            con.execute("ALTER TABLE orders ADD COLUMN wa_notified_at REAL NOT NULL DEFAULT 0")
            con.execute("ALTER TABLE orders ADD COLUMN wa_notified_by TEXT NOT NULL DEFAULT ''")
        if "cart_id" not in cols:
            # Itens fechados juntos no carrinho: um pagamento só e a mesma etapa (ver "Carrinho").
            con.execute("ALTER TABLE orders ADD COLUMN cart_id TEXT")
        con.execute("""CREATE TABLE IF NOT EXISTS cart_items (id TEXT PRIMARY KEY, created_at REAL NOT NULL,
                       customer_id TEXT NOT NULL, customer_name TEXT NOT NULL, customer_email TEXT,
                       customer_whatsapp TEXT, sale_type TEXT NOT NULL, total REAL NOT NULL,
                       folder_path TEXT NOT NULL, data_json TEXT NOT NULL)""")
        con.execute("CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
        # Contas excluídas (só data e quem excluiu), para o Painel.
        con.execute("CREATE TABLE IF NOT EXISTS account_deletions (created_at REAL NOT NULL, deleted_by TEXT NOT NULL DEFAULT '')")
        con.execute("""CREATE TABLE IF NOT EXISTS staff_users (username TEXT PRIMARY KEY, password_hash TEXT NOT NULL,
                       role TEXT NOT NULL, created_at REAL NOT NULL, created_by TEXT NOT NULL DEFAULT '')""")
        con.execute("""CREATE TABLE IF NOT EXISTS staff_totp (username TEXT PRIMARY KEY, secret TEXT NOT NULL,
                       enabled INTEGER NOT NULL DEFAULT 0, last_counter INTEGER NOT NULL DEFAULT 0)""")
        con.execute("""CREATE TABLE IF NOT EXISTS staff_sessions (token_hash TEXT PRIMARY KEY, username TEXT NOT NULL,
                       created_at REAL NOT NULL)""")
        staff_cols = {r["name"] for r in con.execute("PRAGMA table_info(staff_users)").fetchall()}
        if "email" not in staff_cols:
            con.execute("ALTER TABLE staff_users ADD COLUMN email TEXT NOT NULL DEFAULT ''")
        con.execute("""CREATE TABLE IF NOT EXISTS password_resets (token_hash TEXT PRIMARY KEY, kind TEXT NOT NULL,
                       subject TEXT NOT NULL, created_at REAL NOT NULL, used INTEGER NOT NULL DEFAULT 0)""")

        lib_cols = {r["name"] for r in con.execute("PRAGMA table_info(library_categories)").fetchall()}
        if "private" not in lib_cols:
            # Pasta só da empresa: some para o público (grátis e premium); só Admin
            # e contas internas veem e usam as artes dela.
            con.execute("ALTER TABLE library_categories ADD COLUMN private INTEGER NOT NULL DEFAULT 0")
        mockup_cols = {r["name"] for r in con.execute("PRAGMA table_info(shirt_mockups)").fetchall()}
        if "side" not in mockup_cols:
            con.execute("ALTER TABLE shirt_mockups ADD COLUMN side TEXT NOT NULL DEFAULT 'FRONT'")

        seed_library_sides(con)
        relocate_paths(con)


def seed_library_sides(con: Any):
    """Cria os lados Grátis e Premium uma vez só, já com 8 pastas para renomear."""
    for side, label in LIBRARY_SIDES.items():
        if con.execute("SELECT 1 FROM library_categories WHERE id=?", (side,)).fetchone():
            continue
        now = time.time()
        con.executemany(
            "INSERT INTO library_categories (id,created_at,name,parent_id,access) VALUES(?,?,?,?,?)",
            [(side, now, label, None, side)]
            + [(uuid.uuid4().hex[:12], now + i / 1000, f"pasta{i:02d}", side, side) for i in range(1, 9)]
        )


def relocate_paths(con: Any):
    """O banco guarda caminhos absolutos. Com o projeto copiado pra outra
    pasta ou pro servidor (C:\\Users\\... no Linux), eles apontariam pro lugar
    antigo e biblioteca, mockups e pedidos dariam "arquivo não encontrado".
    Cada coluna mora numa pasta conhecida: refaz o caminho pela pasta atual."""
    for table, col, folder in (
        ("artworks", "file_path", ARTWORKS_DIR),
        ("shirt_mockups", "file_path", MOCKUPS_DIR),
        ("library_arts", "file_path", LIBRARY_DIR),
        ("orders", "folder_path", ORDERS_DIR),
        ("orders", "production_drop_path", PRODUCTION_DROP),
    ):
        # Pelo id (existe nas duas bases); o rowid é só do SQLite.
        rows = con.execute(f"SELECT id, {col} AS p FROM {table} WHERE {col} != ''").fetchall()
        for row in rows:
            # Separa por \ e por /: o caminho pode ter vindo do Windows.
            new = str(folder / re.split(r"[\\/]", row["p"].rstrip("\\/"))[-1])
            if new != row["p"]:
                con.execute(f"UPDATE {table} SET {col}=? WHERE id=?", (new, row["id"]))


def safe_name(value: str) -> str:
    out: list[str] = []
    for ch in value.strip():
        if ch.isalnum() or ch in "-_":
            out.append(ch)
        elif ch.isspace():
            out.append("_")
    return "".join(out)[:80] or "arquivo"


def only_digits(value: str) -> str:
    return re.sub(r"\D", "", value or "")


# ---------- Senhas ----------
# Senha nunca é guardada nem dá pra ser recuperada: guardamos só um hash
# PBKDF2-SHA256 com sal aleatório e muitas iterações (lento de propósito, pra
# quem roubar o banco não conseguir testar milhões de senhas por segundo).
# Formato: pbkdf2_sha256$<iterações>$<sal>$<hash>. As iterações ficam no
# próprio hash: dá pra subir PWD_ITERATIONS no futuro e as senhas antigas
# continuam valendo (e são refeitas no próximo login).
PWD_SCHEME = "pbkdf2_sha256"
PWD_ITERATIONS = 600_000   # recomendação da OWASP para PBKDF2-SHA256 (≈150 ms por login)
PWD_MIN_LENGTH = 8
PWD_MAX_LENGTH = 128       # limite só pra ninguém mandar um texto gigante pro hash


def _pbkdf2(password: str, salt: str, iterations: int) -> str:
    return hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), iterations).hex()


def hash_password(password: str) -> str:
    salt = secrets.token_hex(16)
    return f"{PWD_SCHEME}${PWD_ITERATIONS}${salt}${_pbkdf2(password, salt, PWD_ITERATIONS)}"


def verify_password(password: str, stored: str | None) -> bool:
    """Confere em tempo constante. Aceita o formato atual e o antigo
    (`sal$hash`, 100 mil iterações), que é refeito no próximo login."""
    if not stored or len(password) > PWD_MAX_LENGTH:
        return False
    parts = stored.split("$")
    if len(parts) == 4 and parts[0] == PWD_SCHEME and parts[1].isdigit():
        expected, salt, iterations = parts[3], parts[2], int(parts[1])
    elif len(parts) == 2:
        expected, salt, iterations = parts[1], parts[0], 100_000
    else:
        return False
    return hmac.compare_digest(_pbkdf2(password, salt, iterations), expected)


def password_needs_upgrade(stored: str | None) -> bool:
    parts = (stored or "").split("$")
    return not (len(parts) == 4 and parts[0] == PWD_SCHEME and parts[1] == str(PWD_ITERATIONS))


def check_new_password(password: str, what: str = "A senha", personal: tuple[str, ...] = (),
                       min_length: int = 0, strong: bool = False):
    """Tamanho e força. personal: nome, e-mail ou usuário (não podem estar na senha).
    strong/min_length: regra mais dura da equipe (12 caracteres)."""
    min_length = min_length or PWD_MIN_LENGTH
    if len(password) < min_length:
        raise HTTPException(400, f"{what} precisa ter pelo menos {min_length} caracteres.")
    if len(password) > PWD_MAX_LENGTH:
        raise HTTPException(400, f"{what} pode ter no máximo {PWD_MAX_LENGTH} caracteres.")
    problem = password_problem(password, personal, strong=strong)
    if problem:
        raise HTTPException(400, problem)


def check_staff_password_rules(password: str, *personal: str):
    check_new_password(password, personal=tuple(personal), min_length=12, strong=True)


# Hash de uma senha qualquer: o login confere contra ele quando o e-mail não
# existe, pra demorar o mesmo tanto. Sem isso, o tempo da resposta entregava
# quais e-mails têm conta.
_DUMMY_HASH = hash_password(secrets.token_hex(16))


def public_customer(row: dict[str, Any]) -> dict[str, Any]:
    return {
        "id": row["id"],
        "email": row["email"],
        "full_name": row["full_name"],
        "phone": row["phone"],
        "cep": row["cep"],
        "address_number": row["address_number"],
        "document": row["document"],
        "premium_until": row.get("premium_until") or 0,
        "created_at": row.get("created_at") or 0,
        "nickname": row.get("nickname") or "",
        "instagram": row.get("instagram") or "",
        "street": row.get("street") or "",
        "district": row.get("district") or "",
        "city": row.get("city") or "",
        "state": row.get("state") or "",
        "complement": row.get("complement") or "",
        "avatar_url": avatar_url(row),
        "cart_emails": not row.get("cart_mail_off"),
        "internal": bool(row.get("internal")),
        # VIP: preço próprio do metro (a tela mostra o preço certo; o servidor cobra igual).
        "vip": ({"dtf": float(row.get("vip_dtf_price") or 0), "uv": float(row.get("vip_uv_price") or 0)}
                if row.get("vip") else None),
        # Conta criada pelo Google não tem senha: o perfil mostra "Criar senha".
        "has_password": bool(row.get("password_hash")),
    }


UF_LIST = {"AC", "AL", "AP", "AM", "BA", "CE", "DF", "ES", "GO", "MA", "MT", "MS", "MG", "PA", "PB", "PR",
           "PE", "PI", "RJ", "RN", "RS", "RO", "RR", "SC", "SP", "SE", "TO"}


def clean_text(v: str, limit: int) -> str:
    """Texto de uma linha: sem quebras, espaços repetidos nem caracteres de controle."""
    v = re.sub(r"[\x00-\x1f\x7f]", " ", v or "")
    return re.sub(r"\s+", " ", v).strip()[:limit]


def clean_profile_extra(p: "ProfileUpdate") -> dict[str, Any]:
    """Campos extras do perfil. Só volta o que veio (None fica de fora)."""
    out: dict[str, Any] = {}
    if p.nickname is not None:
        out["nickname"] = clean_text(p.nickname, 40)
    if p.instagram is not None:
        ig = clean_text(p.instagram, 80)
        ig = re.sub(r"^(https?://)?(www\.)?instagram\.com/", "", ig, flags=re.I).strip("/@ ")
        if ig and not re.fullmatch(r"[A-Za-z0-9._]{1,30}", ig):
            raise HTTPException(400, "Instagram inválido: use só o @ (letras, números, ponto e _).")
        out["instagram"] = ig
    for key, limit in (("street", 120), ("district", 80), ("city", 80), ("complement", 80)):
        val = getattr(p, key)
        if val is not None:
            out[key] = clean_text(val, limit)
    if p.state is not None:
        uf = clean_text(p.state, 2).upper()
        if uf and uf not in UF_LIST:
            raise HTTPException(400, "Estado (UF) inválido.")
        out["state"] = uf
    if p.cart_emails is not None:
        out["cart_mail_off"] = 0 if p.cart_emails else 1
    return out


def clean_profile(full_name: str, phone: str, cep: str, address_number: str, document: str) -> dict[str, str]:
    """Validação dos dados do cliente, igual no cadastro e no "Meus dados"."""
    profile = {
        "full_name": clean_text(full_name, 120),
        "phone": only_digits(phone),
        "cep": only_digits(cep),
        "address_number": clean_text(address_number, 20),
        "document": only_digits(document),
    }
    if not profile["full_name"]:
        raise HTTPException(400, "Informe o nome completo.")
    # O preenchimento automático do navegador às vezes joga e-mail, telefone ou
    # CPF no campo do nome: nome de verdade tem letra e não tem @.
    if "@" in profile["full_name"] or not re.search(r"[^\W\d_]", profile["full_name"]):
        raise HTTPException(400, "Nome inválido: confira o campo Nome.")
    if profile["address_number"] and not re.fullmatch(r"[0-9A-Za-z\- /]{1,20}", profile["address_number"]):
        raise HTTPException(400, "Número do endereço inválido (ex.: 123, 45A ou S/N).")
    if profile["phone"] and not 10 <= len(profile["phone"]) <= 13:
        raise HTTPException(400, "WhatsApp inválido: use DDD + número, ex.: (47) 99999-9999.")
    if profile["cep"] and len(profile["cep"]) != 8:
        raise HTTPException(400, "CEP inválido, use o formato 00000-000.")
    if profile["document"] and not valid_cpf_cnpj(profile["document"]):
        raise HTTPException(400, "CPF/CNPJ inválido: confira os números.")
    return profile


def valid_cpf_cnpj(doc: str) -> bool:
    """Confere os dígitos verificadores (pega número de telefone ou lixo no campo)."""
    if len(doc) == 11 and len(set(doc)) > 1:
        for n in (9, 10):
            s = sum(int(doc[i]) * (n + 1 - i) for i in range(n))
            if (s * 10 % 11) % 10 != int(doc[n]):
                return False
        return True
    if len(doc) == 14 and len(set(doc)) > 1:
        for n, w in ((12, [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]), (13, [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2])):
            s = sum(int(doc[i]) * w[i] for i in range(n))
            d = 0 if s % 11 < 2 else 11 - s % 11
            if d != int(doc[n]):
                return False
        return True
    return False


# Depois disso o login vence e o cliente entra de novo (um token vazado não
# vale pra sempre).
SESSION_DAYS = 30


def new_session(customer: dict[str, Any]) -> dict[str, Any]:
    """Resposta do login/cadastro: os dados do cliente mais um token de
    sessão. Antes o login ficava só no navegador e o servidor não tinha como
    saber quem estava pedindo; o premium e o download grátis dependem disso."""
    token = secrets.token_urlsafe(32)
    with db() as con:
        con.execute(
            "DELETE FROM customer_sessions WHERE created_at < ?",
            (time.time() - SESSION_DAYS * 86400,)
        )
        con.execute(
            "INSERT INTO customer_sessions (token,customer_id,created_at) VALUES(?,?,?)",
            (token, customer["id"], time.time())
        )
    return {**public_customer(customer), "token": token}


def customer_from_token(token: str | None) -> dict[str, Any] | None:
    if not token:
        return None
    with db() as con:
        row = con.execute(
            """SELECT c.* FROM customer_sessions s JOIN customers c ON c.id=s.customer_id
               WHERE s.token=? AND s.created_at > ?""",
            (token, time.time() - SESSION_DAYS * 86400)
        ).fetchone()
    return dict(row) if row else None


def require_customer(x_customer_token: str | None = Header(None)) -> dict[str, Any]:
    customer = customer_from_token(x_customer_token)
    if not customer:
        raise HTTPException(401, "Entre na sua conta de novo.")
    return customer


def premium_active(customer: dict[str, Any]) -> bool:
    return float(customer.get("premium_until") or 0) > time.time()


class CustomerRegister(BaseModel):
    full_name: str
    email: str
    password: str
    phone: str = ""
    cep: str = ""
    address_number: str = ""
    document: str = ""


class CustomerLogin(BaseModel):
    email: str
    password: str


class GoogleAuth(BaseModel):
    credential: str


class ProfileUpdate(BaseModel):
    full_name: str
    phone: str = ""
    cep: str = ""
    address_number: str = ""
    document: str = ""
    # Campos do perfil novo: None = não mexe (versão antiga da página).
    nickname: str | None = None
    instagram: str | None = None
    street: str | None = None
    district: str | None = None
    city: str | None = None
    state: str | None = None
    complement: str | None = None
    cart_emails: bool | None = None


class PasswordChange(BaseModel):
    current_password: str = ""
    new_password: str


# ---------- Equipe do Admin: sessão, 2FA e papéis ----------
# Papéis: "admin" faz tudo. "impressao" vê os pedidos (sem valores), baixa as
# artes, muda a etapa e avisa o cliente no WhatsApp. "prensa" é igual, mas só
# vê os pedidos com camiseta e as fotos de onde o cliente pôs o DTF. "sync" é o
# login do programa do PC servidor (sync_producao.py): vê todos os pedidos com
# valor (vai no txt da pasta), sem 2FA. O antigo "producao" virou "sync". Os usuários do config.json
# (admin_user e "admins") são admin, salvo "role" no item; os criados pelo
# Admin ficam na tabela staff_users.
# Entrar: POST /api/admin/login com usuário, senha e, se a pessoa ligou o 2FA,
# o código de 6 dígitos do app autenticador. Volta um token de sessão (12 h);
# a senha não trafega mais em toda chamada.
ROLES = {"admin": "Admin", "impressao": "Impressão", "prensa": "Prensa", "sync": "PC servidor (sincronização)"}
LEGACY_ROLES = {"producao": "sync"}
SHIRT_SALE_TYPES = {"FINISHED_SHIRT", "DTF_PLUS_SHIRT"}
# Campos com dinheiro que só o admin (e o PC servidor) recebe.
MONEY_KEYS = {"total", "cost", "payment_ref", "price", "unit_price", "subtotal", "discount", "shipping", "valor"}


def norm_role(role: Any) -> str:
    role = LEGACY_ROLES.get(str(role or ""), str(role or ""))
    return role if role in ROLES else "admin"


def sees_money(staff: dict[str, Any]) -> bool:
    return staff["role"] in ("admin", "sync")


def staff_sees_order(staff: dict[str, Any], row: dict[str, Any]) -> bool:
    if staff["role"] in ("admin", "sync"):
        return True
    if row.get("sale_type") in ("PREMIUM_SUB", "DIGITAL_ART"):
        return False
    return staff["role"] != "prensa" or row.get("sale_type") in SHIRT_SALE_TYPES


def staff_order(order_id: str, staff: dict[str, Any]) -> dict[str, Any]:
    """Pedido que essa pessoa da equipe pode ver; senão 404 (não entrega que existe)."""
    row = load_order(order_id)
    if not row or not staff_sees_order(staff, row):
        raise HTTPException(404, "Pedido não encontrado.")
    return row


def hide_money(order: dict[str, Any]) -> dict[str, Any]:
    for k in list(order):
        if k in MONEY_KEYS:
            order.pop(k)
    data = order.get("data")
    if isinstance(data, dict):
        order["data"] = {k: v for k, v in data.items() if k not in MONEY_KEYS and "price" not in k}
    return order


# Arquivos do pedido que levam o valor: ficam fora do zip de quem não vê valores.
MONEY_FILES = {"pedido.json", "LEIA-ME-PRODUCAO.json"}
STAFF_SESSION_SECONDS = 12 * 3600


def reset_2fa_from_config():
    """config.json: "zerar_2fa": ["usuario"] desliga o 2FA desses usuários ao
    subir o site (quem perdeu o celular e não tem outro admin pra zerar).
    Tire do config.json depois de entrar e ligar o 2FA de novo."""
    users = [str(u) for u in CONFIG.get("zerar_2fa") or [] if u]
    if not users:
        return
    with db() as con:
        for user in users:
            con.execute("DELETE FROM staff_totp WHERE username=?", (user,))
            con.execute("DELETE FROM staff_sessions WHERE username=?", (user,))
    print(f"[aviso] 2FA desligado pelo config.json (zerar_2fa) para: {', '.join(users)}. Tire essa linha depois.")


def get_setting(key: str, default: str = "") -> str:
    with db() as con:
        row = con.execute("SELECT value FROM settings WHERE key=?", (key,)).fetchone()
    return row["value"] if row else default


def set_setting(key: str, value: str):
    with db() as con:
        con.execute("INSERT INTO settings (key, value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    (key, value))


def db_admin_count() -> int:
    with db() as con:
        return con.execute("SELECT COUNT(*) AS n FROM staff_users WHERE role='admin'").fetchone()["n"]


def config_logins_disabled() -> bool:
    """Os logins do config.json podem ser desligados no Admin (Segurança),
    desde que exista ao menos um admin criado no Admin, pra ninguém ficar trancado fora."""
    return get_setting("config_logins_disabled") == "1" and db_admin_count() > 0


def config_staff(include_disabled: bool = False) -> dict[str, dict[str, str]]:
    out: dict[str, dict[str, str]] = {}
    if not include_disabled and config_logins_disabled():
        return out
    items = [{"user": CONFIG.get("admin_user"), "key": CONFIG.get("admin_key"), "role": "admin"}]
    items += list(CONFIG.get("admins") or [])
    for a in items:
        user, key = str(a.get("user") or ""), str(a.get("key") or "")
        if user and key and not key.startswith("TROQUE-"):
            role = norm_role(a.get("role")) if a.get("role") else "admin"
            out.setdefault(user, {"user": user, "key": key, "role": role, "source": "config"})
    return out


def staff_account(user: str) -> dict[str, str] | None:
    cfg = config_staff()
    if user in cfg:
        return cfg[user]
    with db() as con:
        row = con.execute("SELECT username, password_hash, role, email FROM staff_users WHERE username=?", (user,)).fetchone()
    return ({"user": row["username"], "key": row["password_hash"], "role": norm_role(row["role"]), "email": row["email"],
             "source": "equipe"} if row else None)


def staff_totp_row(user: str) -> dict[str, Any] | None:
    with db() as con:
        row = con.execute("SELECT * FROM staff_totp WHERE username=?", (user,)).fetchone()
    return dict(row) if row else None


def totp_code(secret: str, counter: int) -> str:
    key = base64.b32decode(secret + "=" * (-len(secret) % 8), casefold=True)
    digest = hmac.new(key, struct.pack(">Q", counter), "sha1").digest()
    off = digest[-1] & 15
    return f"{(int.from_bytes(digest[off:off + 4], 'big') & 0x7FFFFFFF) % 1_000_000:06d}"


def totp_match(secret: str, code: str, last_counter: int = 0) -> int | None:
    """Confere o código (aceita 30 s de diferença no relógio). Devolve o
    contador usado; código já usado (last_counter) não vale de novo."""
    code = re.sub(r"\D", "", code or "")
    if len(code) != 6:
        return None
    now = int(time.time() // 30)
    for counter in (now - 1, now, now + 1):
        if counter > last_counter and secrets.compare_digest(totp_code(secret, counter), code):
            return counter
    return None


def staff_has_2fa(user: str) -> bool:
    row = staff_totp_row(user)
    return bool(row and row["enabled"])


def check_staff_password(request: Request, user: str, password: str) -> dict[str, str]:
    """Senha da equipe, com o limite de tentativas por IP e por usuário."""
    fail_keys = [f"admin-ip:{client_ip(request)}", f"admin-user:{user.lower()[:100]}"]
    login_guard(fail_keys)
    account = staff_account(user) if user else None
    # Sem usuário certo, confere um hash qualquer: o tempo de resposta não entrega quem existe.
    ok = admin_key_matches(password, account["key"] if account else _DUMMY_HASH)
    if not account or not ok:
        login_failed(fail_keys, "Usuário ou senha inválidos.")
    return account


def new_staff_session(user: str) -> str:
    token = secrets.token_urlsafe(32)
    now = time.time()
    with db() as con:
        con.execute("DELETE FROM staff_sessions WHERE created_at < ?", (now - STAFF_SESSION_SECONDS,))
        con.execute("INSERT INTO staff_sessions (token_hash, username, created_at) VALUES(?,?,?)",
                    (hashlib.sha256(token.encode()).hexdigest(), user, now))
    return token


def staff_from_request(request: Request, token: str | None, user: str | None, key: str | None) -> dict[str, Any]:
    if token:
        with db() as con:
            row = con.execute("SELECT username, created_at FROM staff_sessions WHERE token_hash=?",
                              (hashlib.sha256(token.encode()).hexdigest(),)).fetchone()
        account = staff_account(row["username"]) if row and time.time() - row["created_at"] < STAFF_SESSION_SECONDS else None
        if not account:
            raise HTTPException(401, "Sua sessão do Admin expirou. Entre de novo.")
        return {"user": account["user"], "role": account["role"], "token": token}
    if not config_staff(include_disabled=True) and db_admin_count() == 0:
        raise HTTPException(500, "admin_key ainda não foi trocada em config.json. Configure antes de usar o Admin.")
    user, key = user or "", key or ""
    if not user and not key:
        # Sem nada não é tentativa de login (robô varrendo /api/admin): recusa sem contar.
        raise HTTPException(401, "Entre no Admin.")
    # Usuário e senha no header (programas antigos): só pra quem não ligou o 2FA,
    # senão o 2FA seria contornado.
    account = check_staff_password(request, user, key)
    if staff_has_2fa(account["user"]):
        raise HTTPException(401, "Esse usuário usa verificação em duas etapas: entre pelo login do Admin.")
    return {"user": account["user"], "role": account["role"], "token": None}


def require_staff_login(
    request: Request,
    x_admin_token: str | None = Header(None),
    x_admin_key: str | None = Header(None),
    x_admin_user: str | None = Header(None),
) -> dict[str, Any]:
    """Qualquer pessoa da equipe logada, mesmo admin que ainda não ligou o 2FA
    (é o que deixa ele chegar na aba Segurança pra ligar)."""
    return staff_from_request(request, x_admin_token, x_admin_user, x_admin_key)


def require_staff(
    request: Request,
    x_admin_token: str | None = Header(None),
    x_admin_key: str | None = Header(None),
    x_admin_user: str | None = Header(None),
) -> dict[str, Any]:
    """Qualquer pessoa da equipe. Admin sem o 2FA obrigatório não passa (só a aba Segurança)."""
    staff = staff_from_request(request, x_admin_token, x_admin_user, x_admin_key)
    if staff["role"] == "admin" and admin_2fa_required() and not staff_has_2fa(staff["user"]):
        raise HTTPException(403, "Ligue a verificação em duas etapas (aba Segurança) para usar o Admin.")
    return staff


def require_admin(
    request: Request,
    x_admin_token: str | None = Header(None),
    x_admin_key: str | None = Header(None),
    x_admin_user: str | None = Header(None),
) -> dict[str, Any]:
    """Protege as rotas do Admin. Sem isso, qualquer visitante veria os
    pedidos com dados de clientes ou liberaria pedido como pago sem pagar.
    Só o papel "admin"; a produção usa require_staff."""
    staff = require_admin_setup(request, x_admin_token, x_admin_key, x_admin_user)
    if admin_2fa_required() and not staff_has_2fa(staff["user"]):
        raise HTTPException(403, "Ligue a verificação em duas etapas (aba Segurança) para usar o Admin.")
    return staff


def admin_2fa_required() -> bool:
    return bool(CONFIG.get("admin_2fa_required", True))


def require_admin_setup(
    request: Request,
    x_admin_token: str | None = Header(None),
    x_admin_key: str | None = Header(None),
    x_admin_user: str | None = Header(None),
) -> dict[str, Any]:
    """Papel admin, mesmo sem o 2FA ligado ainda: só pra aba Segurança
    (ligar o 2FA, cuidar da equipe e dos logins do config.json)."""
    staff = staff_from_request(request, x_admin_token, x_admin_user, x_admin_key)
    if staff["role"] != "admin":
        raise HTTPException(403, "Seu usuário não tem acesso a essa parte do Admin.")
    return staff


# Senhas de admin que já bateram com o hash nesta execução. O Admin manda a
# senha em toda chamada; refazer o PBKDF2 (≈150 ms) em cada uma deixaria o
# painel lento. A chave do cache é um HMAC com segredo aleatório do processo:
# nem a senha nem algo que dê pra testar offline fica na memória.
_ADMIN_OK: set[str] = set()
_ADMIN_CACHE_SECRET = secrets.token_bytes(32)


def admin_key_matches(given: str, stored: str) -> bool:
    """`stored` pode ser o hash (pbkdf2_sha256$..., gerado com
    `python app.py --hash-senha`) ou, por compatibilidade, a senha em texto."""
    if not stored.startswith(PWD_SCHEME + "$"):
        return secrets.compare_digest(given.encode(), stored.encode())
    tag = hmac.new(_ADMIN_CACHE_SECRET, f"{stored}\0{given}".encode(), "sha256").hexdigest()
    if tag in _ADMIN_OK:
        return True
    if verify_password(given, stored):
        _ADMIN_OK.add(tag)
        return True
    return False


_RATE_LIMITS: dict[str, list[float]] = {}


# Cabeçalho com o IP real do visitante, posto pelo proxy da hospedagem (que
# apaga o que o visitante mandar). Sem ele, vale o IP da conexão. O
# X-Forwarded-For sozinho não serve: o primeiro IP da lista é o visitante quem
# escreve, e trocá-lo a cada tentativa furaria o limite de senha por IP.
# No Render o tráfego passa pela Cloudflare, que grava o IP real em
# CF-Connecting-IP/True-Client-IP (e apaga o que o visitante mandar).
CLIENT_IP_HEADER = os.getenv("CLIENT_IP_HEADER", "").strip().lower()
IP_HEADERS = ([CLIENT_IP_HEADER] if CLIENT_IP_HEADER else
              ["cf-connecting-ip", "true-client-ip"] if os.getenv("RENDER") else [])


def client_ip(request: Request) -> str:
    for name in IP_HEADERS:
        value = (request.headers.get(name) or "").split(",")[-1].strip()
        if value:
            return value[:64]
    return request.client.host if request.client else "unknown"


def check_rate_limit(key: str, limit: int, window: float, message: str, record: bool = True):
    """Recusa (429) quando `key` já teve `limit` registros nos últimos
    `window` segundos; com record=True este pedido também conta. Fica em
    memória: zera quando o servidor reinicia e não divide entre vários
    processos, mas segura força bruta e abuso básico sem precisar de Redis."""
    now = time.time()
    if len(_RATE_LIMITS) > 10_000:  # muitos IPs diferentes: descarta os parados há um dia
        for k in [k for k, v in _RATE_LIMITS.items() if not v or now - v[-1] > 86400]:
            del _RATE_LIMITS[k]
    hits = _RATE_LIMITS[key] = [t for t in _RATE_LIMITS.get(key, []) if now - t < window]
    if len(hits) >= limit:
        raise HTTPException(429, message)
    if record:
        hits.append(now)


def record_hit(key: str):
    _RATE_LIMITS.setdefault(key, []).append(time.time())


# ---------- Tentativas de senha ----------
# Login do cliente, login do Admin, "senha atual" na troca de senha e senha na
# exclusão da conta: depois de `max_attempts` erros (padrão 5) em `lock_minutes`
# (padrão 15), bloqueia. Conta por IP E pela conta (e-mail/usuário): trocar de
# IP não dá mais chances na mesma conta. Senha certa zera a contagem.
# A contagem vale pra e-mail que nem existe: o bloqueio não entrega quem tem conta.
LOGIN_CFG: dict[str, Any] = CONFIG.get("login") or {}
LOGIN_MAX_ATTEMPTS = int(LOGIN_CFG.get("max_attempts") or 5)
LOGIN_LOCK_SECONDS = float(LOGIN_CFG.get("lock_minutes") or 15) * 60


def _recent_failures(key: str) -> list[float]:
    now = time.time()
    hits = _RATE_LIMITS[key] = [t for t in _RATE_LIMITS.get(key, []) if now - t < LOGIN_LOCK_SECONDS]
    return hits


def login_guard(keys: list[str]):
    """Recusa (429) se qualquer uma das chaves já está bloqueada, dizendo quanto falta."""
    for key in keys:
        hits = _recent_failures(key)
        if len(hits) >= LOGIN_MAX_ATTEMPTS:
            wait = max(1, round((LOGIN_LOCK_SECONDS - (time.time() - hits[0])) / 60))
            raise HTTPException(429, f"Muitas tentativas erradas. Tente de novo em {wait} minuto{'s' if wait > 1 else ''}.")


def login_failed(keys: list[str], message: str, status: int = 401):
    """Registra o erro e responde dizendo quantas tentativas sobram."""
    for key in keys:
        record_hit(key)
    left = LOGIN_MAX_ATTEMPTS - max(len(_recent_failures(k)) for k in keys)
    if left <= 0:
        raise HTTPException(429, f"{message} Você errou {LOGIN_MAX_ATTEMPTS} vezes: tente de novo em "
                                 f"{round(LOGIN_LOCK_SECONDS / 60)} minutos.")
    raise HTTPException(status, f"{message} {'Resta 1 tentativa' if left == 1 else f'Restam {left} tentativas'}.")


def login_ok(keys: list[str]):
    for key in keys:
        _RATE_LIMITS.pop(key, None)


def check_order_rate_limit(customer: dict[str, Any]):
    # Pedidos e premium somados: 20 por hora numa conta já é folga pra cliente de verdade.
    check_rate_limit(f"order:{customer['id']}", 20, 3600,
                     "Muitos pedidos em pouco tempo. Aguarde um pouco e tente de novo.")


def next_order_number() -> str:
    stamp = time.strftime("%y%m%d")
    with db() as con:
        rows = con.execute(
            "SELECT order_number FROM orders WHERE order_number LIKE ?",
            (f"{stamp}-%",)
        ).fetchall()
    # Pelo maior número do dia, não pela contagem: com um pedido apagado do
    # banco, a contagem repetia o número de um pedido que ainda existe.
    last = max((int(r["order_number"].split("-")[1]) for r in rows), default=0)
    return f"{stamp}-{last + 1:04d}"


def image_info(path: Path):
    result: dict[str, int | bool | None] = {"width_px": None, "height_px": None, "has_alpha": None}
    try:
        with Image.open(path) as im:
            result["width_px"], result["height_px"] = im.size
            result["has_alpha"] = (
                im.mode in ("RGBA", "LA")
                or (im.mode == "P" and "transparency" in im.info)
            )
    except Exception:
        pass
    return result


def png_with_dpi(head: bytes, dpi: int) -> bytes:
    """Insere o bloco pHYs (DPI) logo depois do IHDR, se o PNG ainda não tiver
    um. `head` é o começo do arquivo; o IHDR sempre ocupa os bytes 8 a 33."""
    if head[:8] != b"\x89PNG\r\n\x1a\n" or head[12:16] != b"IHDR":
        return head
    if b"pHYs" in head[:head.find(b"IDAT")]:
        return head
    ppm = round(dpi / 0.0254)  # o PNG guarda pixels por metro
    body = b"pHYs" + struct.pack(">IIB", ppm, ppm, 1)
    return head[:33] + struct.pack(">I", 9) + body + struct.pack(">I", zlib.crc32(body)) + head[33:]


async def save_upload(upload: UploadFile, path: Path):
    """Grava o arquivo enviado. O canvas do navegador não grava DPI no PNG, e
    sem isso o RIP/Photoshop abre a arte a 72 dpi, umas 4x maior do que o
    tamanho que o cliente escolheu. Aqui o PNG ganha o dpi do config.
    Acima de max_upload_mb o envio é recusado (o arquivo parcial fica na
    pasta do pedido, que o create_order apaga ao receber o erro)."""
    dpi = int(CONFIG.get("dpi") or 300)
    max_mb = max_upload_mb()
    written = 0
    first = True
    with path.open("wb") as f:
        while chunk := await upload.read(1024 * 1024):
            written += len(chunk)
            if written > max_mb * 1024 * 1024:
                raise HTTPException(413, f"Arquivo grande demais (máximo {max_mb} MB).")
            if first and path.suffix.lower() == ".png":
                chunk = png_with_dpi(chunk, dpi)
            first = False
            f.write(chunk)


# ---------- Biblioteca de artes digitais (hospedada no próprio site) ----------
# Categoria (parent_id vazio) -> subcategoria (parent_id = categoria) -> artes.
# O acesso (free/premium) fica na categoria ou subcategoria onde a arte está.
LIBRARY_EXTS = {".png", ".jpg", ".jpeg", ".webp"}
THUMB_PX = 600  # prévia dos cartões (pública)
THUMB_LOCK = threading.Lock()
# Acima disso o servidor (512 MB) não abre a arte para fazer a miniatura: quem faz
# é o navegador do Admin (no envio, ou na aba Artes para as que faltam).
THUMB_SERVER_MAX_PX = 25_000_000
THUMB_PLACEHOLDER = BASE / "static" / "img" / "arte-sem-previa.webp"


class ThumbTooBig(Exception):
    pass


def digital_cfg() -> dict[str, Any]:
    return CONFIG.get("digital_arts") or {}


def library_art(art_id: str) -> dict[str, Any]:
    with db() as con:
        row = con.execute(
            """SELECT a.*, c.access, COALESCE(c.private,0) AS private FROM library_arts a
               JOIN library_categories c ON c.id=a.category_id WHERE a.id=?""",
            (art_id,)
        ).fetchone()
    if not row:
        raise HTTPException(404, "Arte não encontrada.")
    return dict(row)


def library_preview(art: dict[str, Any]) -> Path:
    """Prévia reduzida (webp, mantém a transparência), gerada uma vez e guardada em cache."""
    dest = DIGITAL_CACHE_DIR / f"lib_{art['id']}_{THUMB_PX}.webp"
    if cloud_get(dest):
        return dest
    # Uma miniatura por vez: com 512 MB no servidor, duas artes grandes ao mesmo
    # tempo derrubavam o site (e a miniatura nunca ficava salva, então caía de novo).
    with THUMB_LOCK:
        if not cloud_get(dest):
            if not cloud_get(art["file_path"]):
                raise HTTPException(404, "Arquivo da arte não encontrado.")
            # Reduz antes de converter: converter o original para RGBA primeiro
            # usava até 4x o tamanho da imagem (PNG de paleta de 9000 px: ~900 MB).
            with Image.open(art["file_path"]) as im:
                if im.width * im.height > THUMB_SERVER_MAX_PX:  # só lê o cabeçalho até aqui
                    raise ThumbTooBig()
                im.thumbnail((THUMB_PX, THUMB_PX), Image.Resampling.LANCZOS, reducing_gap=2.0)
                small = im.convert("RGBA")
            small.save(dest, "WEBP", quality=88)
        try:
            cloud_put(dest)  # a próxima vez não precisa baixar o original
        except cloud_storage.StorageError as exc:
            print(f"[storage] miniatura não salva: {exc}")
    return dest


def remove_library_files(art_id: str, file_path: str):
    thumb = DIGITAL_CACHE_DIR / f"lib_{art_id}_{THUMB_PX}.webp"
    Path(file_path).unlink(missing_ok=True)
    thumb.unlink(missing_ok=True)
    cloud_delete(file_path, thumb)


def write_dtf_report(order_number: str, customer_name: str, sources: list[dict[str, Any]]) -> Path:
    """Relatório pro operador de DTF: nome, metragem e quantidade de cada
    arte, na ordem exata em que o cliente montou a chapa (sources já vem
    nessa ordem, direto da lista gangItems do editor)."""
    folder = SOMENTE_DTF_DIR / f"{order_number}__{safe_name(customer_name)}"
    folder.mkdir(parents=True, exist_ok=True)

    total_qty = sum(int(s.get("qty") or 0) for s in sources)
    lines = [
        "RELATORIO - SOMENTE DTF",
        f"Pedido: {order_number}",
        f"Cliente: {customer_name}",
        f"Data: {time.strftime('%Y-%m-%d %H:%M:%S')}",
        f"Quantidade total de pecas: {total_qty}",
        "",
        "Lista de artes (na ordem exata em que o cliente adicionou):",
    ]
    for i, s in enumerate(sources, start=1):
        name = s.get("name") or "Sem titulo"
        w = s.get("width_cm") or 0
        h = s.get("height_cm") or 0
        qty = s.get("qty") or 0
        lines.append(f"{i}. {name} - Metragem: {w} x {h} cm - Quantidade: {qty}")

    report_path = folder / "RELATORIO_ARTES.txt"
    report_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    try:
        cloud_put(report_path)
    except cloud_storage.StorageError as exc:
        # O pedido já está salvo; se o relatório faltar, a lista das artes
        # ainda está no pedido.json ("sources").
        print(f"[storage] relatório do pedido {order_number} não subiu: {exc}")
    return report_path


# ---------- Preço de venda da camiseta pronta ----------
# Preço fechado por peça (camiseta + estampa). Modelo com "fabrics" tem um
# preço por malha (a Regular: Cotton e Algodão). O Admin muda os valores na
# aba Custos (tabela settings, chave shirt_prices); estes são o padrão.
SHIRT_PRICE_DEFAULTS: dict[str, Any] = {
    "regular": {"fabrics": [{"id": "cotton", "name": "Cotton", "price": 69.99},
                            {"id": "algodao", "name": "Algodão", "price": 59.99}]},
    "oversized": {"price": 79.99},
    "babylook": {"price": 49.99},
    "infantil": {"price": 49.99},
}


def shirt_prices() -> dict[str, Any]:
    saved = json.loads(get_setting("shirt_prices") or "{}")
    out: dict[str, Any] = {}
    for m in CONFIG.get("shirt_models") or []:
        base = SHIRT_PRICE_DEFAULTS.get(m["id"]) or {"price": float(m.get("base_price") or 0)}
        mine = saved.get(m["id"]) or {}
        if base.get("fabrics"):
            got = {f["id"]: f for f in mine.get("fabrics") or []}
            out[m["id"]] = {"fabrics": [{**f, "price": float(got.get(f["id"], {}).get("price", f["price"]))}
                                        for f in base["fabrics"]]}
        else:
            out[m["id"]] = {"price": float(mine.get("price", base.get("price") or 0))}
    return out


def shirt_models() -> list[dict[str, Any]]:
    """Modelos do config.json com o preço de venda (e as malhas) de agora."""
    prices = shirt_prices()
    return [{**m, **prices.get(m["id"], {})} for m in CONFIG.get("shirt_models") or []]


DTF_PRICE_DEFAULT = 50.0  # R$ por metro do DTF Têxtil (o Admin muda na aba Custos)
DTF_UV_PRICE_DEFAULT = 50.0  # R$ por metro do DTF UV
# Chapas montadas no editor: DTF Têxtil (DTF_ONLY, rolo de 58,5 cm) e DTF UV (rolo de 29 cm).
DTF_SHEET_TYPES = ("DTF_ONLY", "DTF_UV")


def dtf_price_per_m() -> float:
    """Preço de venda do metro do DTF: um valor só pra qualquer metragem."""
    try:
        return float(get_setting("dtf_price_per_m") or DTF_PRICE_DEFAULT)
    except ValueError:
        return DTF_PRICE_DEFAULT


def dtf_uv_price_per_m() -> float:
    try:
        return float(get_setting("dtf_uv_price_per_m") or DTF_UV_PRICE_DEFAULT)
    except ValueError:
        return DTF_UV_PRICE_DEFAULT


def sheet_spec(sale_type: str) -> dict[str, float]:
    """Largura do rolo, chapa mínima e preço do metro de cada tipo de chapa."""
    if sale_type == "DTF_UV":
        return {"width_cm": float(CONFIG.get("dtf_uv_sheet_width_cm") or 29),
                "min_height_cm": float(CONFIG.get("dtf_uv_sheet_min_height_cm") or 100),
                "price_per_m": dtf_uv_price_per_m()}
    return {"width_cm": float(CONFIG.get("dtf_sheet_width_cm") or 58.5),
            "min_height_cm": float(CONFIG.get("dtf_sheet_min_height_cm") or 0),
            "price_per_m": dtf_price_per_m()}


def premium_dtf_discount() -> float:
    """Desconto (%) no metro do DTF pra quem tem premium ativo. Padrão 10."""
    pct = digital_cfg().get("premium_dtf_discount_pct")
    return max(0.0, min(90.0, float(10 if pct is None else pct)))


def vip_price(customer: dict[str, Any] | None, sale_type: str) -> float:
    """Preço do metro combinado com o cliente VIP (0 = sem preço próprio)."""
    if not customer or not customer.get("vip"):
        return 0.0
    key = "vip_uv_price" if sale_type == "DTF_UV" else "vip_dtf_price"
    try:
        return max(0.0, float(customer.get(key) or 0))
    except (TypeError, ValueError):
        return 0.0


def calc_order_total(
    sale_type: str,
    data: dict[str, Any],
    digital_artwork_row: dict[str, Any] | None,
    premium: bool = False,
    customer: dict[str, Any] | None = None,
) -> float:
    """Preço calculado aqui, com os valores do config.json. O total que o
    navegador manda é só a estimativa da tela: antes ele ia direto pro
    banco, e qualquer um podia criar um pedido de R$ 0,01 editando o JSON."""
    pricing = CONFIG.get("pricing", {})

    if sale_type == "DIGITAL_ART":
        if not digital_artwork_row:
            raise HTTPException(400, "Arte digital não informada.")
        return round(float(digital_artwork_row["digital_price"]), 2)

    if sale_type in DTF_SHEET_TYPES:
        # Metragem medida no arquivo da chapa (é ele que vai pra impressão),
        # não no height_cm que o navegador informa.
        spec = sheet_spec(sale_type)
        art = data.get("production_art") or {}
        width_px, height_px = art.get("width_px"), art.get("height_px")
        if not width_px or not height_px:
            raise HTTPException(400, "Envie o arquivo da chapa.")
        dpi = float(CONFIG.get("dpi") or 300)
        if width_px / dpi * 2.54 > spec["width_cm"] + 0.5:
            raise HTTPException(400, "A chapa é mais larga que o rolo de DTF.")
        height_cm = max(height_px / dpi * 2.54, spec["min_height_cm"])
        meters = height_cm / 100
        price_per_m = spec["price_per_m"]
        vip = vip_price(customer, sale_type)
        if vip:
            # Cliente VIP: o preço combinado vale no lugar do normal (e do desconto Premium).
            data["vip_price_per_m"] = vip
            return round(max(meters, 0.1) * vip, 2)
        if premium and premium_dtf_discount():
            price_per_m = float(price_per_m) * (1 - premium_dtf_discount() / 100)
            data["premium_dtf_discount_pct"] = premium_dtf_discount()
        return round(max(meters, 0.1) * float(price_per_m), 2)

    # Camiseta (FINISHED_SHIRT / DTF_PLUS_SHIRT): preço por peça.
    product = data.get("product") or {}
    models = shirt_models()
    model = (
        next((m for m in models if m["id"] == product.get("shirt_model_id")), None)
        or next((m for m in models if m["name"] == product.get("shirt_model")), None)
    )
    if not model:
        raise HTTPException(400, "Modelo de camiseta inválido.")
    sent_sizes = product.get("sizes") or {}
    sizes: dict[str, int] = {}
    # O modelo pode ter tamanhos próprios (o infantil usa 2 a 16).
    for size in model.get("sizes") or CONFIG.get("sizes") or []:
        try:
            sizes[size] = max(0, int(sent_sizes.get(size) or 0))
        except (TypeError, ValueError):
            sizes[size] = 0
    qty = sum(sizes.values())
    if qty < 1:
        raise HTTPException(400, "Informe a quantidade em pelo menos um tamanho.")
    # Grava as quantidades já limpas: é isso que a produção vai ler.
    product["sizes"] = sizes
    data["product"] = product
    data["dtf_quantity"] = qty
    if sale_type == "FINISHED_SHIRT":
        unit = float(model.get("price") or 0)
        if model.get("fabrics"):
            fabric = next((f for f in model["fabrics"] if f["id"] == product.get("fabric_id")), None)
            if not fabric:
                raise HTTPException(400, f"Escolha a malha da camiseta {model['name']}.")
            unit = float(fabric["price"])
            product["fabric"] = fabric["name"]
            product["shirt_model"] = f"{model['name']} {fabric['name']}"
        if unit <= 0:
            raise HTTPException(400, "Este modelo ainda está sem preço. Fale com a loja.")
        return round(qty * unit, 2)
    unit = float(pricing.get("dtf_only_unit", 0)) + float(model.get("base_price", 0))
    return round(qty * unit, 2)


def load_order(order_id: str) -> dict[str, Any] | None:
    with db() as con:
        row = con.execute("SELECT * FROM orders WHERE id=?", (order_id,)).fetchone()
    return dict(row) if row else None


def order_group(row: dict[str, Any]) -> list[dict[str, Any]]:
    """Os itens fechados juntos no carrinho (um pagamento só, a mesma etapa).
    Pedido de um item só: ele mesmo."""
    if not row.get("cart_id"):
        return [row]
    with db() as con:
        rows = con.execute("SELECT * FROM orders WHERE cart_id=? ORDER BY order_number", (row["cart_id"],)).fetchall()
    return [dict(r) for r in rows]


def payment_reference(row: dict[str, Any]) -> str:
    """O que vai no external_reference do Mercado Pago: o carrinho, ou o pedido avulso."""
    return row.get("cart_id") or row["id"]


def orders_by_reference(ref: str) -> list[dict[str, Any]]:
    if not ref:
        return []
    with db() as con:
        rows = con.execute("SELECT * FROM orders WHERE id=? OR cart_id=? ORDER BY order_number", (ref, ref)).fetchall()
    return [dict(r) for r in rows]


def cart_number(row: dict[str, Any]) -> str:
    """Número da compra: o do carrinho (261114-0002) pra um item 261114-0002-1."""
    try:
        cart = json.loads(row.get("data_json") or "{}").get("cart") or {}
    except ValueError:
        cart = {}
    return str(cart.get("number") or row["order_number"])


def production_folder_name(row: dict[str, Any]) -> str:
    return f"{row['order_number']}__{safe_name(row['customer_name'])}__{safe_name(row['sale_type'])}"


def is_production_file(name: str) -> bool:
    """O que vai pra produção: as artes, as fotos de posição e o pedido.json."""
    return name == "pedido.json" or name.startswith(("ARTE_PRODUCAO", "POSICAO_", "ARTE_DIGITAL", "ORIGINAL_"))


def release_paid_order_to_production(order_id: str):
    row = load_order(order_id)
    if not row:
        raise HTTPException(404, "Pedido não encontrado.")
    if row["payment_status"] != "PAID":
        raise HTTPException(400, "Pedido ainda não está pago.")

    source_folder = Path(row["folder_path"])
    if not source_folder.exists() and not (STORE and STORE.list_files(source_folder)):
        raise HTTPException(500, "Pasta original do pedido não encontrada.")

    data = json.loads(row["data_json"])
    drop_folder = PRODUCTION_DROP / production_folder_name(row)
    readme = drop_folder / "LEIA-ME-PRODUCAO.json"

    if drop_folder.exists() or (STORE and STORE.list_files(drop_folder)):
        with db() as con:
            # Pedido já marcado como pronto não volta pra "em produção" se o
            # pagamento for aprovado de novo (webhook repetido).
            con.execute(
                """UPDATE orders SET production_drop_path=?,
                   status=CASE WHEN status='PRONTO' THEN status ELSE 'LIBERADO_PRODUCAO' END
                   WHERE id=?""",
                (str(drop_folder), order_id)
            )
        return str(drop_folder)

    drop_folder.mkdir(parents=True, exist_ok=False)

    try:
        # No servidor (STORE) as artes já estão no Storage e o PC da produção
        # baixa direto de lá (sync_producao.py): copiar 500 MB pra uma pasta
        # que ninguém abre só gastaria espaço. Aqui fica só o LEIA-ME.
        for p in ([] if STORE else source_folder.iterdir()):
            if not p.is_file():
                continue
            if is_production_file(p.name):
                shutil.copy2(p, drop_folder / p.name)

        resumo: dict[str, Any] = {
            "pedido": row["order_number"],
            "cliente": row["customer_name"],
            "tipo": row["sale_type"],
            "valor": row["total"],
            "pagamento": "PAID",
            "liberado_em": time.strftime("%Y-%m-%d %H:%M:%S"),
            "dados": data
        }
        readme.write_text(json.dumps(resumo, ensure_ascii=False, indent=2), encoding="utf-8")
        cloud_put(readme)

        with db() as con:
            con.execute(
                "UPDATE orders SET status='LIBERADO_PRODUCAO', production_drop_path=? WHERE id=?",
                (str(drop_folder), order_id)
            )

        return str(drop_folder)
    except Exception:
        shutil.rmtree(drop_folder, ignore_errors=True)
        raise


def finish_paid_order(order_id: str) -> str | None:
    """Pedido pago: camiseta/DTF vai pra pasta de produção; o plano premium
    soma os dias no acesso do cliente (uma vez só por pedido)."""
    row = load_order(order_id)
    if not row:
        raise HTTPException(404, "Pedido não encontrado.")
    if row["sale_type"] != "PREMIUM_SUB":
        return release_paid_order_to_production(order_id)
    data = json.loads(row["data_json"])
    with db() as con:
        claimed = con.execute(
            "UPDATE orders SET status='PREMIUM_LIBERADO' WHERE id=? AND status!='PREMIUM_LIBERADO'",
            (order_id,)
        ).rowcount
        if not claimed:
            return None  # já liberado antes: aprovar de novo não soma mais dias
        cust = con.execute(
            "SELECT premium_until FROM customers WHERE id=?", (data.get("customer_id"),)
        ).fetchone()
        if not cust:
            raise HTTPException(404, "Cliente do pedido não encontrado.")
        # Renovou antes de vencer: os dias novos contam a partir do fim do atual.
        start = max(time.time(), float(cust["premium_until"] or 0))
        until = start + int(data.get("premium_days") or 30) * 86400
        con.execute("UPDATE customers SET premium_until=? WHERE id=?", (until, data["customer_id"]))
    return None


def unpaid_limit_seconds() -> float:
    # Política de Reembolso: pedido não pago é cancelado 24 h depois de criado.
    return float(CONFIG.get("unpaid_cancel_hours") or 24) * 3600


def cancel_stale_orders():
    """Cancela os pedidos não pagos que passaram do prazo. Roda sempre que
    alguém olha os pedidos (Admin, Minha conta, pagar), então não precisa de
    tarefa agendada. Os arquivos ficam: pagou por fora? O Admin ainda marca
    como pago."""
    with db() as con:
        con.execute(
            """UPDATE orders SET status='CANCELADO'
               WHERE payment_status='PENDING' AND status='AGUARDANDO_PAGAMENTO' AND created_at < ?""",
            (time.time() - unpaid_limit_seconds(),)
        )


# Pagamentos que não são venda: teste do Admin e pedidos da conta interna.
# Ficam fora da receita do Painel e não mandam evento de compra pro GA/Meta.
NO_SALE_REFS = ("TESTE", "INTERNO")
INTERNAL_PREMIUM_UNTIL = 4102444800.0  # 01/01/2100: o Premium "sem prazo" da conta interna


def mark_order_paid(order_id: str, payment_ref: str | None = None, method: str = "") -> str | None:
    """Pagamento aprovado (Admin, webhook ou retorno do Mercado Pago). Só o
    primeiro aviso muda o status: o provedor repete o webhook, e um pedido
    já pronto não pode voltar pra "pagamento aprovado"."""
    with db() as con:
        newly_paid = con.execute(
            """UPDATE orders SET payment_status='PAID', status='PAGAMENTO_APROVADO', paid_at=?,
               payment_ref=COALESCE(?, payment_ref), payment_method=? WHERE id=? AND payment_status!='PAID'""",
            (time.time(), payment_ref, method, order_id)
        ).rowcount
    if newly_paid and payment_ref not in NO_SALE_REFS:
        # Em segundo plano: o webhook do Mercado Pago tem 22 s pra receber o 200.
        threading.Thread(target=send_server_purchase, args=(order_id,), daemon=True).start()
    return finish_paid_order(order_id)


# ---------- Compra enviada pelo servidor (GA4 e Meta) ----------
# O evento do navegador só sai quando o cliente volta ao site depois de pagar.
# Quem paga o Pix e fecha a aba sumia das métricas: aqui o servidor manda a
# compra quando o pagamento é aprovado. Só pra quem deu consentimento (o
# pedido guarda a escolha em data["tracking"]), e com o número do pedido como
# id: GA (transaction_id) e Meta (event_id) descartam a repetição do navegador.
def clean_tracking(raw: Any, request: Request) -> dict[str, Any]:
    t = raw if isinstance(raw, dict) else {}
    out: dict[str, Any] = {"analytics": t.get("analytics") is True, "marketing": t.get("marketing") is True}
    if out["analytics"]:
        out["ga_client_id"] = str(t.get("ga_client_id") or "")[:64]
        out["ga_session_id"] = str(t.get("ga_session_id") or "")[:32]
    if out["marketing"]:
        out["fbp"] = str(t.get("fbp") or "")[:120]
        out["fbc"] = str(t.get("fbc") or "")[:300]
        # A Meta cruza a compra com o anúncio também pelo IP e navegador de quem comprou.
        out["ip"] = client_ip(request)
        out["user_agent"] = (request.headers.get("user-agent") or "")[:400]
    return out


def post_json(url: str, body: dict[str, Any]) -> int:
    req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=10) as resp:
        return resp.status


def send_server_purchase(order_id: str):
    row = load_order(order_id)
    if not row:
        return
    t = json.loads(row["data_json"]).get("tracking") or {}
    number, value = row["order_number"], round(float(row["total"]), 2)
    item = {"item_id": row["sale_type"], "item_name": row["sale_type"], "price": value, "quantity": 1}
    ga_id, ga_secret = tracking_id("GA4_MEASUREMENT_ID", r"G-[A-Z0-9]{4,20}"), os.getenv("GA4_API_SECRET", "").strip()
    if t.get("analytics") and t.get("ga_client_id") and ga_id and ga_secret:
        params: dict[str, Any] = {"transaction_id": number, "value": value, "currency": "BRL", "items": [item]}
        if t.get("ga_session_id"):
            params["session_id"] = t["ga_session_id"]  # junta a compra à visita que veio do anúncio
        try:
            post_json(
                "https://www.google-analytics.com/mp/collect?"
                + urllib.parse.urlencode({"measurement_id": ga_id, "api_secret": ga_secret}),
                {"client_id": t["ga_client_id"], "events": [{"name": "purchase", "params": params}]},
            )
        except Exception as exc:
            print(f"[ga4] compra {number} não enviada: {exc}")
    pixel, token = tracking_id("META_PIXEL_ID", r"\d{6,20}"), os.getenv("META_CAPI_TOKEN", "").strip()
    if t.get("marketing") and pixel and token:
        user = {k: v for k, v in {"client_ip_address": t.get("ip"), "client_user_agent": t.get("user_agent"),
                                  "fbp": t.get("fbp"), "fbc": t.get("fbc")}.items() if v}
        version = os.getenv("META_GRAPH_VERSION", "v25.0").strip() or "v25.0"
        event: dict[str, Any] = {
            "event_name": "Purchase", "event_time": int(time.time()), "event_id": number,
            "action_source": "website", "user_data": user,
            "custom_data": {"currency": "BRL", "value": value, "order_id": number},
        }
        if site_url():
            event["event_source_url"] = site_url() + "/"
        try:
            post_json(f"https://graph.facebook.com/{version}/{pixel}/events?"
                      + urllib.parse.urlencode({"access_token": token}), {"data": [event]})
        except Exception as exc:
            print(f"[meta-capi] compra {number} não enviada: {exc}")


# ---------- Pagamento online: Mercado Pago (Checkout Pro) ----------
# O cliente paga numa página do Mercado Pago (Pix, cartão, boleto). O site
# fica sabendo de dois jeitos: o webhook (só no servidor com https) e a
# conferência na volta do pagamento / botão "Já paguei, verificar".
MP_API = "https://api.mercadopago.com"


def mp_token() -> str:
    return os.getenv("MERCADOPAGO_ACCESS_TOKEN", "").strip()


def site_url() -> str:
    """Endereço público do site (SITE_URL no .env). O Mercado Pago só aceita
    voltar pro site e avisar os pagamentos num domínio de verdade: com
    127.0.0.1 ele mostra "Algo deu errado" no fim do pagamento."""
    url = os.getenv("SITE_URL", "").strip().rstrip("/")
    return url if url.startswith("https://") else ""


def mp_request(method: str, path: str, body: dict[str, Any] | None = None, missing_ok: bool = False,
               idempotency_key: str = "") -> dict[str, Any]:
    headers = {"Authorization": f"Bearer {mp_token()}", "Content-Type": "application/json"}
    if idempotency_key:  # o mesmo estorno pedido 2x não devolve 2x
        headers["X-Idempotency-Key"] = idempotency_key
    req = urllib.request.Request(
        MP_API + path, method=method,
        data=json.dumps(body).encode() if body is not None else None,
        headers=headers,
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as e:
        if missing_ok and e.code == 404:
            return {}
        # O motivo fica no log do servidor (journalctl): ao cliente vai só o aviso.
        print(f"[mercadopago] {method} {path} -> {e.code}: {e.read().decode('utf-8', 'replace')[:500]}")
        raise HTTPException(502, "O Mercado Pago recusou a operação. Tente de novo em instantes.")
    except (urllib.error.URLError, TimeoutError):
        raise HTTPException(502, "Não foi possível falar com o Mercado Pago. Tente de novo em instantes.")


def mp_payment_method(payment: dict[str, Any]) -> str:
    kind, method = payment.get("payment_type_id") or "", payment.get("payment_method_id") or ""
    if method == "pix" or kind == "bank_transfer":
        return "pix"
    if kind == "ticket":
        return "boleto"
    return "cartao" if kind else ""


def apply_mp_payment(payment: dict[str, Any]) -> bool:
    """Libera o pedido de um pagamento buscado na API do Mercado Pago (nunca
    o que veio no corpo do webhook, que qualquer um pode forjar), se estiver
    aprovado e cobrir o valor do pedido."""
    if payment.get("status") != "approved":
        return False
    # Pedido avulso: uma linha. Carrinho: todos os itens, pagos de uma vez.
    rows = [r for r in orders_by_reference(str(payment.get("external_reference") or ""))
            if r["payment_status"] != "REFUNDED"]  # estornado não volta a valer
    if len(rows) > 1:  # item que a loja ou o cliente cancelou antes de pagar fica de fora
        rows = [r for r in rows if not (r["status"] == "CANCELADO" and r.get("cancel_by"))] or rows
    if not rows:
        return False
    paid, need = float(payment.get("transaction_amount") or 0), sum(float(r["total"]) for r in rows)
    if payment.get("currency_id") != "BRL" or paid + 0.01 < need:
        print(f"[mercadopago] pagamento {payment.get('id')} de {paid} não cobre o pedido {rows[0]['order_number']} ({need})")
        return False
    for r in rows:
        mark_order_paid(r["id"], str(payment.get("id") or "") or None, mp_payment_method(payment))
    return True


# ---------- Backup dos dados ----------
# O banco (contas, pedidos, sessões, solicitações LGPD, métricas) é copiado
# sozinho a cada `every_hours` (padrão 24 h) pra BACKUP_DIR, e as cópias com
# mais de `keep_days` (padrão 14) somem — sempre ficam pelo menos as 3 últimas.
# A cópia usa a API de backup do SQLite: fica certinha mesmo com o site
# gravando no meio. Arquivos (artes dos pedidos, biblioteca) não entram aqui:
# na VPS quem cuida deles é o deploy/backup.sh.
BACKUP_NAME = re.compile(r"studio_\d{4}-\d{2}-\d{2}_\d{6}(?:_[a-z]+)?\.db")


def backup_hours() -> float:
    return float(BACKUP_CFG.get("every_hours") or 24)


def list_backups() -> list[Path]:
    """Do mais novo pro mais antigo."""
    return sorted((p for p in BACKUP_DIR.glob("studio_*.db") if BACKUP_NAME.fullmatch(p.name)),
                  key=lambda p: p.stat().st_mtime, reverse=True)


def backup_database(tag: str = "") -> Path:
    BACKUP_DIR.mkdir(parents=True, exist_ok=True)
    name = f"studio_{time.strftime('%Y-%m-%d_%H%M%S')}{'_' + tag if tag else ''}.db"
    dest, tmp = BACKUP_DIR / name, BACKUP_DIR / (name + ".tmp")
    src, dst = sqlite3.connect(DB_PATH, timeout=30), sqlite3.connect(tmp)
    try:
        src.backup(dst)
        healthy = dst.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
    finally:
        dst.close()
        src.close()
    if not healthy:
        tmp.unlink(missing_ok=True)
        raise RuntimeError("a cópia do banco não passou na verificação de integridade")
    tmp.replace(dest)  # só aparece na lista depois de pronta e conferida
    prune_backups()
    return dest


def prune_backups():
    keep_days = float(BACKUP_CFG.get("keep_days") or 14)
    limit = time.time() - keep_days * 86400
    for old in list_backups()[3:]:
        if old.stat().st_mtime < limit:
            old.unlink(missing_ok=True)


def backup_loop():
    """Roda em segundo plano enquanto o servidor estiver ligado."""
    while True:
        try:
            last = list_backups()[:1]
            if not last or time.time() - last[0].stat().st_mtime >= backup_hours() * 3600:
                print(f"[backup] banco salvo em {backup_database()}")
        except Exception as exc:
            print(f"[backup] FALHOU: {exc}")
        time.sleep(600)


def restore_database(source: Path):
    """python app.py --restaurar <arquivo>: com o servidor DESLIGADO. Antes de
    trocar, guarda o banco atual como backup "_antes" (dá pra voltar)."""
    if IS_PG:
        sys.exit(PG_BACKUP_MSG)
    import socket
    with socket.socket() as s:
        s.settimeout(0.5)
        if s.connect_ex(("127.0.0.1", int(os.getenv("PORT", "8787")))) == 0:
            sys.exit("Desligue o servidor antes de restaurar (feche o start.bat ou: systemctl stop ripfire).")
    if not source.is_file():
        sys.exit(f"Arquivo não encontrado: {source}")
    chk = sqlite3.connect(f"file:{source}?mode=ro", uri=True)
    try:
        ok = chk.execute("PRAGMA integrity_check").fetchone()[0] == "ok"
        has_tables = chk.execute("SELECT COUNT(*) FROM sqlite_master WHERE name IN ('customers','orders')").fetchone()[0] == 2
    except sqlite3.DatabaseError:
        ok = has_tables = False
    finally:
        chk.close()
    if not (ok and has_tables):
        sys.exit("Esse arquivo não é um backup válido do Ripfire.")
    if DB_PATH.exists():
        print(f"Banco atual guardado em {backup_database('antes')}")
    for extra in (DB_PATH.with_name(DB_PATH.name + "-wal"), DB_PATH.with_name(DB_PATH.name + "-shm")):
        extra.unlink(missing_ok=True)
    shutil.copy2(source, DB_PATH)
    print(f"Restaurado: {source.name} → {DB_PATH}. Pode ligar o servidor de novo.")


def seed_default_mockups():
    """Fotos 3D das camisetas (mockups_padrao/, com as áreas de impressão já
    ajustadas). Entram sozinhas quando o site não tem nenhum mockup: banco
    novo no Supabase, PC novo. Depois disso o Admin troca à vontade."""
    manifest = BASE / "mockups_padrao" / "mockups.json"
    if not manifest.is_file():
        return
    with db() as con:
        if con.execute("SELECT COUNT(*) FROM shirt_mockups").fetchone()[0]:
            return
    added = 0
    for i, m in enumerate(json.loads(manifest.read_text(encoding="utf-8"))):
        src = BASE / "mockups_padrao" / m["file"]
        if not src.is_file():
            continue
        dest = MOCKUPS_DIR / f"padrao_{m['file']}"
        shutil.copyfile(src, dest)
        try:
            cloud_put(dest)
        except cloud_storage.StorageError as exc:
            print(f"[mockups] {m['file']} não subiu pro Storage: {exc}")
            continue
        with db() as con:
            # id fixo + ON CONFLICT: dois processos subindo juntos não duplicam.
            added += con.execute(
                """INSERT INTO shirt_mockups
                   (id,created_at,model_id,color,side,file_path,preview_url,print_x,print_y,print_w,print_h)
                   VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING""",
                (f"padrao_{Path(m['file']).stem}", time.time() + i / 1000, m["model_id"], m["color"], m["side"],
                 str(dest), f"/media/mockups/{dest.name}", m["print_x"], m["print_y"], m["print_w"], m["print_h"])
            ).rowcount
    print(f"[mockups] {added} fotos padrão carregadas")


init_db()
reset_2fa_from_config()
if STORE:
    try:
        STORE.ensure_bucket()
    except cloud_storage.StorageError as exc:
        print(f"[storage] AVISO: não consegui conferir o bucket do Supabase: {exc}")
try:
    seed_default_mockups()
except Exception as exc:  # sem mockup o site ainda funciona (desenho da camiseta)
    print(f"[mockups] falhou ao carregar as fotos padrão: {exc}")

# Modalidades desligadas temporariamente (a opção também está comentada no
# index.html). Para reativar uma, basta tirar daqui.
DISABLED_SALE_TYPES = {"DTF_PLUS_SHIRT"}
# Abas de manga direita/esquerda desligadas por enquanto (os botões estão
# comentados no index.html). Para reativar, mude para True e tire o comentário.
SLEEVES_ENABLED = False

# Sem /docs e /openapi.json: no site publicado eles listariam todas as rotas
# (inclusive as de admin) pra qualquer visitante.
class _QuietHealthCheck(logging.Filter):
    """Tira do registro a checagem de saúde do Render (GET /api/config a cada 5 s,
    vinda da rede interna 10.x): eram ~17 mil linhas por dia escondendo os erros.
    Quem abre o site (IP de fora) continua aparecendo."""
    def filter(self, record: logging.LogRecord) -> bool:
        args = record.args if isinstance(record.args, tuple) else ()
        if len(args) >= 3 and str(args[2]).startswith("/api/config"):
            return not str(args[0]).startswith(("10.", "127."))
        return True


logging.getLogger("uvicorn.access").addFilter(_QuietHealthCheck())

app = FastAPI(title="Ripfire Studio Local", version="2.0.0", docs_url=None, redoc_url=None, openapi_url=None)
app.mount("/static", StaticFiles(directory=BASE / "static"), name="static")
MEDIA_ROOT = (BASE / "media").resolve()


# ---------- Proteções em toda resposta ----------
# CSP: o navegador só roda script do próprio site e dos poucos serviços que a
# loja usa (leitores de PDF/TIFF, login do Google, GA/GTM e Pixel, quando o
# visitante aceita). Script injetado por um ataque (XSS) não roda.
def _supabase_origin() -> str:
    url = os.getenv("SUPABASE_URL", "").strip().rstrip("/")
    return url if url.startswith("https://") else ""


CSP = "; ".join([
    "default-src 'self'",
    "script-src 'self' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://accounts.google.com/gsi/client "
    "https://www.googletagmanager.com https://connect.facebook.net",
    # style inline: o site usa style="..." no HTML gerado (não executa código).
    "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style",
    f"img-src 'self' data: blob: https://*.supabase.co {_supabase_origin()} https://*.google-analytics.com "
    "https://*.googletagmanager.com https://www.facebook.com https://*.googleusercontent.com",
    "font-src 'self' data:",
    f"connect-src 'self' https://*.supabase.co {_supabase_origin()} https://accounts.google.com/gsi/ "
    "https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com "
    "https://www.facebook.com https://connect.facebook.net https://cdnjs.cloudflare.com https://cdn.jsdelivr.net",
    "frame-src https://accounts.google.com/gsi/ https://www.googletagmanager.com",
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
])
SECURITY_HEADERS = {
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",  # o site não abre dentro de iframe de outro site (clickjacking)
    "Referrer-Policy": "strict-origin-when-cross-origin",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=(), interest-cohort=()",
    # same-origin-allow-popups: o login do Google abre um popup.
    "Cross-Origin-Opener-Policy": "same-origin-allow-popups",
}
# Recebem POST de fora (Mercado Pago), autenticados pelo segredo/consulta ao MP.
CSRF_EXEMPT = ("/api/payments/",)
API_LIMIT, API_WINDOW = 900, 300  # por IP: 900 chamadas em 5 minutos (3/s em média)


def _same_origin(request: Request) -> bool:
    origin = request.headers.get("origin") or ""
    if not origin:
        return True
    host = (request.headers.get("x-forwarded-host") or request.headers.get("host") or "").lower()
    return urllib.parse.urlsplit(origin).netloc.lower() == host


@app.middleware("http")
async def security_middleware(request: Request, call_next):
    proto = request.headers.get("x-forwarded-proto", request.url.scheme)
    path = request.url.path
    # HTTPS: o Render já redireciona, isto é a garantia caso chegue algo em http.
    if proto == "http" and request.headers.get("x-forwarded-proto"):
        return Response(status_code=308, headers={"Location": str(request.url.replace(scheme="https"))})
    if path.startswith("/api/"):
        # CSRF: o login é por token no header (nada de cookie), então outro site
        # não consegue agir em nome do cliente. Mesmo assim, chamada que muda
        # dados vinda de página de outro site (Origin diferente) é recusada.
        if request.method in ("POST", "PUT", "PATCH", "DELETE") and not path.startswith(CSRF_EXEMPT) \
                and request.headers.get("origin") and not _same_origin(request):
            return JSONResponse({"detail": "Origem não permitida."}, status_code=403)
        # Miniaturas da biblioteca não contam: uma pasta aberta pede dezenas de uma
        # vez, e vários clientes na mesma rede do celular dividem o mesmo IP.
        if not (request.method == "GET" and path.endswith("/thumb")):
            try:
                check_rate_limit(f"api:{client_ip(request)}", API_LIMIT, API_WINDOW,
                                 "Muitas requisições em pouco tempo. Aguarde alguns minutos.")
            except HTTPException as exc:
                return JSONResponse({"detail": exc.detail}, status_code=429, headers={"Retry-After": "60"})
    response = await call_next(request)
    for k, v in SECURITY_HEADERS.items():
        response.headers.setdefault(k, v)
    if proto == "https":
        response.headers.setdefault("Strict-Transport-Security", "max-age=31536000")
    if path.startswith("/api/"):
        # Dados de cliente e do Admin não ficam guardados em cache do navegador/proxy.
        response.headers.setdefault("Cache-Control", "no-store")
    return response


@app.get("/media/{file_path:path}")
def media_file(file_path: str):
    """Catálogo, mockups e artes da IA. Antes era uma pasta estática; agora,
    se o arquivo não está no disco (servidor reiniciado), vem do Storage."""
    path = (MEDIA_ROOT / file_path).resolve()
    if MEDIA_ROOT not in path.parents or not cloud_get(path):
        raise HTTPException(404, "Arquivo não encontrado.")
    return FileResponse(path, headers={"Cache-Control": "max-age=86400"})


@app.api_route("/", methods=["GET", "HEAD"])
def index():
    # HEAD: monitores de "site no ar" (UptimeRobot etc.) perguntam com HEAD; antes
    # recebiam 405 e achariam que o site caiu.
    # no-cache: o navegador sempre confere se a página mudou. Sem isso ele
    # reaproveitava um index.html antigo junto com um app.js novo e as
    # abas de lado da camisa paravam de funcionar.
    return FileResponse(BASE / "static" / "index.html", headers={"Cache-Control": "no-cache"})


ROBOTS_TXT = """User-agent: *
Allow: /
Disallow: /api/
Disallow: /media/
"""


@app.get("/robots.txt", include_in_schema=False)
def robots_txt():
    # Buscadores (Google etc.) pedem isto; antes dava 404. Página e termos podem ser
    # indexados; as rotas internas (/api) e os arquivos enviados (/media) não.
    return Response(ROBOTS_TXT, media_type="text/plain", headers={"Cache-Control": "max-age=86400"})


@app.get("/favicon.ico", include_in_schema=False)
def favicon():
    # O navegador pede /favicon.ico em toda visita; sem isso cada uma gerava um 404.
    return FileResponse(BASE / "static" / "img" / "logo.png", media_type="image/png",
                        headers={"Cache-Control": "max-age=604800"})


@app.get("/privacidade")
def privacy_policy():
    return FileResponse(BASE / "static" / "privacidade.html", headers={"Cache-Control": "no-cache"})


@app.get("/termos")
def terms_of_service():
    return FileResponse(BASE / "static" / "termos.html", headers={"Cache-Control": "no-cache"})


@app.get("/lgpd")
def lgpd_form():
    return FileResponse(BASE / "static" / "lgpd.html", headers={"Cache-Control": "no-cache"})


@app.get("/reembolso")
def refund_policy():
    return FileResponse(BASE / "static" / "reembolso.html", headers={"Cache-Control": "no-cache"})


def tracking_id(env: str, pattern: str) -> str:
    """ID de GA4/Pixel do .env, só se tiver o formato certo: ele vai parar
    dentro de uma URL de script no navegador."""
    value = os.getenv(env, "").strip()
    return value if re.fullmatch(pattern, value) else ""


@app.get("/api/config")
def get_config() -> dict[str, Any]:
    """Só expõe o que a loja precisa pra funcionar no navegador. NUNCA
    devolva CONFIG inteiro aqui: ele guarda admin_key, admin_user e o
    webhook_secret de pagamento, que qualquer visitante veria em texto
    puro se essa rota (pública, sem autenticação) vazasse o dict todo."""
    return {
        "store_name": CONFIG.get("store_name"),
        "max_print_width_cm": CONFIG.get("max_print_width_cm"),
        "max_print_height_cm": CONFIG.get("max_print_height_cm"),
        "dpi": CONFIG.get("dpi"),
        "shirt_models": shirt_models(),
        "shirt_colors": CONFIG.get("shirt_colors"),
        "sizes": CONFIG.get("sizes"),
        "size_print_limits": CONFIG.get("size_print_limits"),
        "pricing": {**(CONFIG.get("pricing") or {}), "dtf_price_per_m": dtf_price_per_m(),
                    "dtf_uv_price_per_m": dtf_uv_price_per_m()},
        "dtf_sheet_width_cm": CONFIG.get("dtf_sheet_width_cm"),
        "dtf_sheet_min_height_cm": CONFIG.get("dtf_sheet_min_height_cm"),
        "dtf_uv_sheet_width_cm": sheet_spec("DTF_UV")["width_cm"],
        "dtf_uv_sheet_min_height_cm": sheet_spec("DTF_UV")["min_height_cm"],
        "ai_enabled": bool(os.getenv("OPENAI_API_KEY")),
        "ai_model": os.getenv("OPENAI_IMAGE_MODEL", "gpt-image-2"),
        "google_client_id": os.getenv("GOOGLE_CLIENT_ID", ""),
        # Só preço e duração: as pastas do Drive não saem do servidor.
        "premium_price": digital_cfg().get("premium_price_month"),
        "premium_days": digital_cfg().get("premium_days"),
        "premium_dtf_discount": premium_dtf_discount(),
        # Com o Mercado Pago configurado, criar o pedido já leva pro pagamento.
        "online_payment": bool(mp_token()),
        # Com o Supabase Storage, as artes do pedido vão do navegador direto pra ele.
        "direct_upload": bool(STORE),
        # Métricas e anúncios (só carregam no navegador com o consentimento do visitante).
        "ga4_id": tracking_id("GA4_MEASUREMENT_ID", r"G-[A-Z0-9]{4,20}"),
        "meta_pixel_id": tracking_id("META_PIXEL_ID", r"\d{6,20}"),
        "gtm_id": tracking_id("GTM_CONTAINER_ID", r"GTM-[A-Z0-9]{4,12}"),
    }


@app.post("/api/auth/register")
def register_customer(payload: CustomerRegister, request: Request) -> dict[str, Any]:
    # Contas em série do mesmo IP são robô (cada conta libera pedidos e IA).
    check_rate_limit(f"register:{client_ip(request)}", 10, 3600,
                     "Muitas contas criadas daqui em pouco tempo. Tente de novo mais tarde.")
    profile = clean_profile(payload.full_name, payload.phone, payload.cep, payload.address_number, payload.document)
    email = payload.email.strip().lower()
    password = payload.password

    if "@" not in email or len(email) < 5:
        raise HTTPException(400, "E-mail inválido.")
    check_new_password(password, personal=(email, profile["full_name"]))

    exists_msg = "Já existe uma conta com esse e-mail. Use \"Entrar\"."
    with db() as con:
        existing = con.execute("SELECT id FROM customers WHERE email=?", (email,)).fetchone()
        if existing:
            raise HTTPException(409, exists_msg)
    cid = uuid.uuid4().hex[:12]
    try:
        with db() as con:
            con.execute(
                """INSERT INTO customers
                   (id,created_at,email,password_hash,full_name,phone,cep,address_number,document,terms_accepted_at)
                   VALUES(?,?,?,?,?,?,?,?,?,?)""",
                (cid, time.time(), email, hash_password(password), profile["full_name"], profile["phone"],
                 profile["cep"], profile["address_number"], profile["document"], time.time())
            )
            row = con.execute("SELECT * FROM customers WHERE id=?", (cid,)).fetchone()
    except dbcompat.IntegrityError:
        # Dois cadastros iguais ao mesmo tempo (clique duplo): o 1º criou a conta.
        raise HTTPException(409, exists_msg)
    return new_session(dict(row))


@app.post("/api/auth/login")
def login_customer(payload: CustomerLogin, request: Request) -> dict[str, Any]:
    """Entra com e-mail, ou com nome de usuário (só contas que têm um, como as
    internas). Sem "@" e sem conta com esse usuário, responde 404 "staff": a tela
    tenta então o login da equipe (Admin)."""
    email = payload.email.strip().lower()
    if "@" not in email:
        with db() as con:
            row = con.execute("SELECT * FROM customers WHERE username<>'' AND lower(username)=?", (email,)).fetchone()
        if not row:
            raise HTTPException(404, "staff")
    fail_keys = [f"login-ip:{client_ip(request)}", f"login-email:{email[:200]}"]
    login_guard(fail_keys)
    if "@" in email:
        with db() as con:
            row = con.execute("SELECT * FROM customers WHERE email=?", (email,)).fetchone()
    # E-mail inexistente também passa pelo hash: mesmo tempo de resposta.
    ok = verify_password(payload.password, row["password_hash"] if row and row["password_hash"] else _DUMMY_HASH)
    if not row or not row["password_hash"] or not ok:
        login_failed(fail_keys, "E-mail ou senha incorretos.")
    login_ok(fail_keys)
    if password_needs_upgrade(row["password_hash"]):
        # Senha no formato antigo (100 mil iterações): refeita agora, sem o cliente perceber.
        with db() as con:
            con.execute("UPDATE customers SET password_hash=? WHERE id=?", (hash_password(payload.password), row["id"]))
    return new_session(dict(row))


@app.get("/api/me")
def get_me(customer: dict[str, Any] = Depends(require_customer)) -> dict[str, Any]:
    """Dados atualizados do cliente logado (o premium muda quando o
    pagamento é aprovado, sem a pessoa precisar entrar de novo)."""
    return public_customer(customer)


@app.post("/api/auth/logout")
def logout_customer(x_customer_token: str | None = Header(None)) -> dict[str, Any]:
    if x_customer_token:
        with db() as con:
            con.execute("DELETE FROM customer_sessions WHERE token=?", (x_customer_token,))
    return {"ok": True}


def legacy_email(customer: dict[str, Any]) -> str:
    """Pedido de antes do customer_id existir é achado pelo e-mail, mas só pra
    conta com e-mail confirmado (entrou com o Google). Sem isso, alguém que
    criasse conta com o e-mail de outra pessoa veria os pedidos antigos dela."""
    return customer["email"].lower() if customer.get("google_sub") else " sem e-mail confirmado "


def order_is_customers(row: dict[str, Any], customer: dict[str, Any]) -> bool:
    if row.get("customer_id"):
        return row["customer_id"] == customer["id"]
    return (row.get("customer_email") or "").strip().lower() == legacy_email(customer)


def order_for_customer(row: dict[str, Any]) -> dict[str, Any]:
    """Resumo do pedido pro "Minha conta" (sem o data_json inteiro)."""
    data = json.loads(row["data_json"])
    dpi = float(CONFIG.get("dpi") or 300)

    def size_cm(art: dict[str, Any] | None) -> dict[str, float] | None:
        # Medida real do arquivo de produção, não a que o navegador informou.
        if not art or not art.get("width_px") or not art.get("height_px"):
            return None
        return {"w": round(art["width_px"] / dpi * 2.54, 1), "h": round(art["height_px"] / dpi * 2.54, 1)}

    is_dtf = row["sale_type"] in DTF_SHEET_TYPES
    art_keys = (("FRONT", "production_art"), ("BACK", "production_art_back"),
                ("SLEEVE_R", "production_art_sleeve_right"), ("SLEEVE_L", "production_art_sleeve_left"))
    # Artes premium da biblioteca usadas no pedido (o editor grava premium_id nas fontes).
    used_ids = {
        src.get("premium_id")
        for key in ("sources", "sources_front", "sources_back", "sources_sleeve_right", "sources_sleeve_left")
        for src in data.get(key) or [] if src.get("premium_id")
    }
    premium_names: list[str] = []
    if used_ids:
        with db() as con:
            premium_names = [r["name"] for r in con.execute(
                f"""SELECT a.name FROM library_arts a JOIN library_categories c ON c.id=a.category_id
                    WHERE c.access='premium' AND a.id IN ({','.join('?' * len(used_ids))})""",
                tuple(used_ids)
            )]
    return {
        "id": row["id"],
        "order_number": row["order_number"],
        "created_at": row["created_at"],
        "sale_type": row["sale_type"],
        "status": row["status"],
        "payment_status": row["payment_status"],
        "total": row["total"],
        "product": data.get("product"),
        "art_sizes": {} if is_dtf else {
            side: size_cm(data.get(key)) for side, key in art_keys if size_cm(data.get(key))
        },
        "placements": [side for side, key in (("FRONT", "placement_front"), ("BACK", "placement_back")) if data.get(key)],
        "sheet": size_cm(data.get("production_art")) if is_dtf else None,
        "sources": [
            {k: s.get(k) for k in ("name", "width_cm", "height_cm", "qty")} for s in data.get("sources") or []
        ] if is_dtf else [],
        "premium_arts": sorted(premium_names),
        "premium_days": data.get("premium_days"),
        # Carrinho: {"number": número da compra, "item": 1, "of": 3}; pedido avulso não tem.
        "cart_id": row.get("cart_id") or "",
        "cart": data.get("cart"),
        "stage": row.get("stage") or "",
        # Quem cancelou: "cliente" ou a loja (o nome do usuário da equipe não vai pro cliente).
        "canceled_by": "" if row["status"] != "CANCELADO" else (
            "cliente" if row.get("cancel_by") == "cliente" else "loja" if row.get("cancel_by") else "prazo"),
        "refunded": row["payment_status"] == "REFUNDED",
    }


@app.get("/api/me/profile")
def get_profile(customer: dict[str, Any] = Depends(require_customer)) -> dict[str, Any]:
    cancel_stale_orders()
    with db() as con:
        orders = con.execute(
            """SELECT * FROM orders
               WHERE (customer_id=? OR (customer_id IS NULL AND lower(customer_email)=?)) AND customer_hidden=0
               ORDER BY created_at DESC, order_number""",
            (customer["id"], legacy_email(customer))
        ).fetchall()
        downloads = con.execute(
            """SELECT d.art_id, MAX(d.art_name) AS art_name, MAX(d.created_at) AS last_at, COUNT(*) AS times,
                      MAX(CASE WHEN a.id IS NOT NULL THEN 1 ELSE 0 END) AS available, MAX(c.name) AS category, MAX(c.access) AS access,
                      MAX(COALESCE(c.private,0)) AS private
               FROM digital_downloads d
               LEFT JOIN library_arts a ON a.id=d.art_id
               LEFT JOIN library_categories c ON c.id=a.category_id
               WHERE d.customer_id=?
               GROUP BY d.art_id ORDER BY last_at DESC""",
            (customer["id"],)
        ).fetchall()
    return {
        "customer": public_customer(customer),
        "orders": [order_for_customer(dict(r)) for r in orders],
        "downloads": [with_private_thumb(dict(d), d["art_id"]) for d in downloads],
    }


@app.get("/api/me/orders/{order_id}/placement/{side}")
def my_order_placement(order_id: str, side: str, customer: dict[str, Any] = Depends(require_customer)):
    """Foto de posição (POSICAO_*) de um pedido do próprio cliente."""
    row = load_order(order_id)
    key = {"FRONT": "placement_front", "BACK": "placement_back"}.get(side)
    if not row or not key or not order_is_customers(row, customer):
        raise HTTPException(404, "Foto não encontrada.")
    info = json.loads(row["data_json"]).get(key) or {}
    path = Path(row["folder_path"]) / str(info.get("file") or "")
    if not info.get("file") or not cloud_get(path):
        raise HTTPException(404, "Foto não encontrada.")
    return FileResponse(path)


@app.get("/api/admin/orders/{order_id}/placement/{side}")
def staff_order_placement(order_id: str, side: str, staff: dict[str, Any] = Depends(require_staff)):
    """Foto da camisa com a arte onde o cliente pôs: é por ela que a prensa acerta o lugar."""
    row = staff_order(order_id, staff)
    key = {"FRONT": "placement_front", "BACK": "placement_back"}.get(side)
    info = (json.loads(row["data_json"] or "{}").get(key) or {}) if key else {}
    path = Path(row["folder_path"] or "") / str(info.get("file") or "")
    if not info.get("file") or not cloud_get(path):
        raise HTTPException(404, "Foto não encontrada.")
    return FileResponse(path)


@app.patch("/api/me")
def update_me(payload: ProfileUpdate, customer: dict[str, Any] = Depends(require_customer)) -> dict[str, Any]:
    profile = clean_profile(payload.full_name, payload.phone, payload.cep, payload.address_number, payload.document)
    profile.update(clean_profile_extra(payload))
    cols = list(profile)  # nomes fixos (vêm do código, não do cliente)
    with db() as con:
        con.execute(
            f"UPDATE customers SET {', '.join(f'{c}=?' for c in cols)} WHERE id=?",
            (*[profile[c] for c in cols], customer["id"])
        )
        row = con.execute("SELECT * FROM customers WHERE id=?", (customer["id"],)).fetchone()
    return public_customer(dict(row))


# ---------- Foto do perfil ----------
# O navegador já manda a foto cortada e pequena; o servidor confere e regrava
# em 256x256 webp. O link leva uma assinatura: só quem recebe o link (o próprio
# cliente e o Admin) consegue abrir, sem precisar do token no <img>.
AVATAR_DIR = BASE / "data" / "avatars"
AVATAR_PX = 256


def avatar_path(customer_id: str) -> Path:
    return AVATAR_DIR / f"{customer_id}.webp"


def avatar_sig(customer_id: str) -> str:
    return hmac.new(mail_secret(), f"avatar:{customer_id}".encode(), "sha256").hexdigest()[:20]


def avatar_url(row: dict[str, Any]) -> str:
    at = row.get("avatar_at") or 0
    if not at:
        return ""
    return f"/api/avatar/{row['id']}/{avatar_sig(row['id'])}.webp?v={int(at)}"


def remove_avatar(customer_id: str):
    path = avatar_path(customer_id)
    path.unlink(missing_ok=True)
    try:
        cloud_delete(path)
    except Exception as exc:  # noqa: BLE001
        print(f"[storage] foto do perfil não apagada: {exc}")


@app.post("/api/me/avatar")
async def upload_avatar(photo: UploadFile = File(...), customer: dict[str, Any] = Depends(require_customer)):
    data = await photo.read(5 * 1024 * 1024 + 1)
    if len(data) > 5 * 1024 * 1024:
        raise HTTPException(400, "Foto grande demais (máximo 5 MB).")
    import io
    try:
        with Image.open(io.BytesIO(data)) as im:
            if im.width * im.height > 40_000_000:
                raise HTTPException(400, "Foto grande demais.")
            im = im.convert("RGB")
            side = min(im.size)  # corta no centro, quadrada
            left, top = (im.width - side) // 2, (im.height - side) // 2
            im = im.crop((left, top, left + side, top + side)).resize((AVATAR_PX, AVATAR_PX), Image.Resampling.LANCZOS)
            AVATAR_DIR.mkdir(parents=True, exist_ok=True)
            im.save(avatar_path(customer["id"]), "WEBP", quality=85)
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(400, "Não deu para ler essa imagem. Use JPG, PNG ou WEBP.")
    try:
        await run_in_threadpool(cloud_put, avatar_path(customer["id"]))
    except cloud_storage.StorageError as exc:
        print(f"[storage] foto do perfil: {exc}")
        raise HTTPException(502, "Não foi possível guardar a foto agora. Tente de novo.")
    with db() as con:
        con.execute("UPDATE customers SET avatar_at=? WHERE id=?", (time.time(), customer["id"]))
        row = con.execute("SELECT * FROM customers WHERE id=?", (customer["id"],)).fetchone()
    return public_customer(dict(row))


@app.delete("/api/me/avatar")
def delete_avatar(customer: dict[str, Any] = Depends(require_customer)) -> dict[str, Any]:
    remove_avatar(customer["id"])
    with db() as con:
        con.execute("UPDATE customers SET avatar_at=0 WHERE id=?", (customer["id"],))
        row = con.execute("SELECT * FROM customers WHERE id=?", (customer["id"],)).fetchone()
    return public_customer(dict(row))


@app.get("/api/avatar/{customer_id}/{sig}.webp")
def get_avatar(customer_id: str, sig: str):
    if not re.fullmatch(r"[0-9a-f]{6,40}", customer_id) or not hmac.compare_digest(sig.encode(), avatar_sig(customer_id).encode()):
        raise HTTPException(404, "Foto não encontrada.")
    path = avatar_path(customer_id)
    if not cloud_get(path):
        raise HTTPException(404, "Foto não encontrada.")
    return FileResponse(path, media_type="image/webp", headers={"Cache-Control": "private, max-age=604800"})


# ---------- Endereço pelo CEP ----------
@app.get("/api/cep/{cep}")
def lookup_cep(cep: str, request: Request, customer: dict[str, Any] = Depends(require_customer)) -> dict[str, Any]:
    """Rua, bairro, cidade e UF do CEP (ViaCEP), pra o cliente não digitar."""
    cep = only_digits(cep)
    if len(cep) != 8:
        raise HTTPException(400, "CEP inválido.")
    check_rate_limit(f"cep:{customer['id']}", 30, 600, "Muitas consultas de CEP. Tente daqui a pouco.")
    try:
        with urllib.request.urlopen(f"https://viacep.com.br/ws/{cep}/json/", timeout=6) as r:
            d = json.loads(r.read() or b"{}")
    except Exception:
        raise HTTPException(502, "Não foi possível consultar o CEP agora. Preencha à mão.")
    if d.get("erro"):
        raise HTTPException(404, "CEP não encontrado.")
    return {"street": d.get("logradouro") or "", "district": d.get("bairro") or "",
            "city": d.get("localidade") or "", "state": d.get("uf") or ""}


@app.post("/api/me/password")
def change_password(
    payload: PasswordChange,
    customer: dict[str, Any] = Depends(require_customer),
    x_customer_token: str | None = Header(None),
) -> dict[str, Any]:
    check_new_password(payload.new_password, "A nova senha",
                       personal=(customer.get("email", ""), customer.get("full_name", "")))
    # Quem entrou pelo Google não tem senha ainda: cria sem pedir a atual.
    if customer.get("password_hash"):
        fail_keys = [f"pwd:{customer['id']}"]
        login_guard(fail_keys)
        if not verify_password(payload.current_password, customer["password_hash"]):
            login_failed(fail_keys, "Senha atual incorreta.", 400)
        login_ok(fail_keys)
    with db() as con:
        con.execute(
            "UPDATE customers SET password_hash=? WHERE id=?",
            (hash_password(payload.new_password), customer["id"])
        )
        # Desconecta os outros aparelhos; este continua logado.
        con.execute(
            "DELETE FROM customer_sessions WHERE customer_id=? AND token!=?",
            (customer["id"], x_customer_token or "")
        )
    return {"ok": True}


@app.post("/api/auth/google")
def login_with_google(payload: GoogleAuth) -> dict[str, Any]:
    client_id = os.getenv("GOOGLE_CLIENT_ID", "")
    if not client_id:
        raise HTTPException(503, "Login com Google não configurado (GOOGLE_CLIENT_ID ausente no .env).")

    from google.auth.transport import requests as google_requests
    from google.oauth2 import id_token as google_id_token

    try:
        claims = google_id_token.verify_oauth2_token(  # pyright: ignore[reportUnknownMemberType]
            payload.credential, google_requests.Request(), client_id
        )
    except ValueError:
        raise HTTPException(401, "Token do Google inválido.")

    email = str(claims.get("email", "")).strip().lower()
    if not email:
        raise HTTPException(400, "A conta Google não tem e-mail disponível.")
    sub = str(claims.get("sub", ""))
    full_name = str(claims.get("name") or email.split("@")[0])

    with db() as con:
        row = con.execute("SELECT * FROM customers WHERE google_sub=?", (sub,)).fetchone()
        if not row:
            row = con.execute("SELECT * FROM customers WHERE email=?", (email,)).fetchone()
            if row:
                con.execute("UPDATE customers SET google_sub=? WHERE id=?", (sub, row["id"]))
                row = con.execute("SELECT * FROM customers WHERE id=?", (row["id"],)).fetchone()
        if not row:
            cid = uuid.uuid4().hex[:12]
            con.execute(
                """INSERT INTO customers
                   (id,created_at,email,password_hash,full_name,phone,cep,address_number,document,google_sub,terms_accepted_at)
                   VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
                (cid, time.time(), email, None, full_name, "", "", "", "", sub, time.time())
            )
            row = con.execute("SELECT * FROM customers WHERE id=?", (cid,)).fetchone()

    return new_session(dict(row))


# ---------- LGPD: direitos do titular (art. 18) ----------
LGPD_KINDS = {
    "ACESSO": "Confirmar e acessar meus dados",
    "CORRECAO": "Corrigir dados",
    "EXCLUSAO": "Excluir meus dados",
    "PORTABILIDADE": "Portabilidade dos dados",
    "COMPARTILHAMENTO": "Saber com quem meus dados são compartilhados",
    "REVOGACAO": "Revogar consentimento",
    "OPOSICAO": "Oposição a um tratamento",
    "OUTRO": "Outro assunto de privacidade",
}
LGPD_DEADLINE_DAYS = 15  # prazo de resposta prometido na Política de Privacidade


class PrivacyRequest(BaseModel):
    name: str
    email: str
    document: str = ""
    kind: str
    message: str = ""


class AccountDelete(BaseModel):
    confirm: str
    password: str = ""


@app.post("/api/lgpd/requests")
def create_privacy_request(
    payload: PrivacyRequest, request: Request, x_customer_token: str | None = Header(None),
) -> dict[str, Any]:
    """Formulário do titular (também pra quem não tem conta). Cada pedido
    ganha um protocolo e fica no Admin até ser respondido."""
    check_rate_limit(f"lgpd:{client_ip(request)}", 5, 3600,
                     "Muitas solicitações em pouco tempo. Tente de novo mais tarde.")
    name, email = payload.name.strip(), payload.email.strip().lower()
    if not name:
        raise HTTPException(400, "Informe seu nome.")
    if "@" not in email or len(email) < 5:
        raise HTTPException(400, "E-mail inválido.")
    if payload.kind not in LGPD_KINDS:
        raise HTTPException(400, "Escolha o tipo de solicitação.")
    customer = customer_from_token(x_customer_token)
    rid = uuid.uuid4().hex[:12]
    protocol = f"LGPD-{time.strftime('%y%m%d')}-{secrets.token_hex(3).upper()}"
    with db() as con:
        con.execute(
            """INSERT INTO privacy_requests (id,protocol,created_at,customer_id,name,email,document,kind,message)
               VALUES(?,?,?,?,?,?,?,?,?)""",
            (rid, protocol, time.time(), customer["id"] if customer else None, name[:200], email[:200],
             only_digits(payload.document)[:14], payload.kind, payload.message.strip()[:3000])
        )
    return {"ok": True, "protocol": protocol, "deadline_days": LGPD_DEADLINE_DAYS}


def customer_orders(con: sqlite3.Connection, customer: dict[str, Any]) -> list[sqlite3.Row]:
    return con.execute(
        """SELECT * FROM orders WHERE customer_id=? OR (customer_id IS NULL AND lower(customer_email)=?)
           ORDER BY created_at DESC""",
        (customer["id"], legacy_email(customer))
    ).fetchall()


@app.get("/api/me/export")
def export_my_data(customer: dict[str, Any] = Depends(require_customer)):
    """Acesso e portabilidade (art. 18, II e V): tudo que a loja guarda do
    cliente num JSON legível por pessoas e por outros sistemas."""
    with db() as con:
        orders = customer_orders(con, customer)
        downloads = con.execute(
            "SELECT art_name, created_at FROM digital_downloads WHERE customer_id=? ORDER BY created_at",
            (customer["id"],)
        ).fetchall()
        requests_ = con.execute(
            "SELECT protocol, created_at, kind, message, status FROM privacy_requests WHERE customer_id=? OR email=?",
            (customer["id"], legacy_email(customer))
        ).fetchall()
        sessions = con.execute(
            "SELECT COUNT(*) FROM customer_sessions WHERE customer_id=?", (customer["id"],)
        ).fetchone()[0]
    iso = lambda ts: time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(ts)) if ts else None  # noqa: E731
    data = {
        "gerado_em": iso(time.time()),
        "loja": CONFIG.get("store_name"),
        "conta": {
            **{k: v for k, v in public_customer(customer).items() if k not in ("has_password",)},
            "criada_em": iso(customer.get("created_at")),
            "premium_ate": iso(customer.get("premium_until")),
            "termos_aceitos_em": iso(customer.get("terms_accepted_at")),
            "login_com_google": bool(customer.get("google_sub")),
            "tem_senha": bool(customer.get("password_hash")),
            "sessoes_ativas": sessions,
        },
        "pedidos": [
            {**order_for_customer(dict(o)), "criado_em": iso(o["created_at"]),
             "pagamento_mercadopago": o["payment_ref"]}
            for o in orders
        ],
        "downloads_de_artes": [{"arte": d["art_name"], "em": iso(d["created_at"])} for d in downloads],
        "solicitacoes_lgpd": [
            {"protocolo": r["protocol"], "em": iso(r["created_at"]), "tipo": LGPD_KINDS.get(r["kind"], r["kind"]),
             "mensagem": r["message"], "situacao": r["status"]}
            for r in requests_
        ],
        "observacao": "As artes enviadas nos pedidos podem ser pedidas pelo formulário em /lgpd.",
    }
    return JSONResponse(data, headers={"Content-Disposition": 'attachment; filename="meus-dados-ripfire.json"'})


@app.delete("/api/me")
def delete_my_account(payload: AccountDelete, customer: dict[str, Any] = Depends(require_customer)) -> dict[str, Any]:
    """Exclusão (art. 18, VI). Some a conta, as sessões, o histórico de
    downloads e os pedidos não pagos (com os arquivos). Pedidos pagos ficam
    com nome e e-mail, pela obrigação fiscal (art. 16, I), como diz a política."""
    if payload.confirm.strip().upper() != "EXCLUIR":
        raise HTTPException(400, 'Digite EXCLUIR para confirmar.')
    if customer.get("password_hash"):
        fail_keys = [f"pwd:{customer['id']}"]
        login_guard(fail_keys)
        if not verify_password(payload.password, customer["password_hash"]):
            login_failed(fail_keys, "Senha incorreta.", 400)
    return {"ok": True, "deleted_unpaid_orders": delete_customer_account(customer, "cliente")}


def delete_customer_account(customer: dict[str, Any], by: str = "cliente") -> int:
    """Apaga a conta (pelo próprio cliente ou pelo Admin): sessões, downloads e
    pedidos não pagos com os arquivos. Pedidos pagos ficam (obrigação fiscal)."""
    with db() as con:
        unpaid = [dict(o) for o in customer_orders(con, customer) if o["payment_status"] != "PAID"]
        con.executemany("DELETE FROM orders WHERE id=?", [(o["id"],) for o in unpaid])
        con.execute("DELETE FROM customer_sessions WHERE customer_id=?", (customer["id"],))
        con.execute("DELETE FROM digital_downloads WHERE customer_id=?", (customer["id"],))
        cart = [dict(r) for r in con.execute("SELECT * FROM cart_items WHERE customer_id=?", (customer["id"],)).fetchall()]
        con.execute("DELETE FROM cart_items WHERE customer_id=?", (customer["id"],))
        # As solicitações LGPD ficam (comprovam o atendimento), sem o vínculo com a conta.
        con.execute("UPDATE privacy_requests SET customer_id=NULL WHERE customer_id=?", (customer["id"],))
        con.execute("DELETE FROM customers WHERE id=?", (customer["id"],))
        con.execute("INSERT INTO account_deletions (created_at, deleted_by) VALUES(?,?)", (time.time(), by))
    remove_avatar(customer["id"])
    for o in unpaid:
        remove_order_files(o)
    for item in cart:
        remove_cart_files(item)
    cleanup_staged_uploads(customer["id"], max_age=0)
    return len(unpaid)


def remove_order_files(o: dict[str, Any]):
    """Apaga do disco e do Storage as pastas de um pedido que saiu do banco."""
    report_dir = SOMENTE_DTF_DIR / f"{o['order_number']}__{safe_name(o['customer_name'])}"
    for folder in (o.get("folder_path"), o.get("production_drop_path"), str(report_dir)):
        if folder:
            shutil.rmtree(folder, ignore_errors=True)
            cloud_delete_dir(folder)


# ---------- Apagar do histórico os pedidos cancelados ----------
# Cliente: o cancelado que nunca foi pago some de vez (com os arquivos); o que
# teve pagamento (estornado) só sai da lista dele, a loja guarda o registro.
# Admin: apaga de vez qualquer cancelado.
def forget_canceled(rows: list[dict[str, Any]], by_customer: bool) -> int:
    gone = [r for r in rows if r["status"] == "CANCELADO" and (not by_customer or r["payment_status"] == "PENDING")]
    hide = [r for r in rows if by_customer and r["status"] == "CANCELADO" and r["payment_status"] != "PENDING"]
    with db() as con:
        con.executemany("DELETE FROM orders WHERE id=?", [(r["id"],) for r in gone])
        con.executemany("UPDATE orders SET customer_hidden=1 WHERE id=?", [(r["id"],) for r in hide])
    for r in gone:
        remove_order_files(r)
    return len(gone) + len(hide)


@app.delete("/api/me/orders/{order_id}")
def customer_forget_order(order_id: str, customer: dict[str, Any] = Depends(require_customer)) -> dict[str, Any]:
    row = load_order(order_id)
    if not row or not order_is_customers(row, customer):
        raise HTTPException(404, "Pedido não encontrado.")
    if row["status"] != "CANCELADO":
        raise HTTPException(400, "Só pedido cancelado sai do histórico.")
    return {"ok": True, "removed": forget_canceled([row], by_customer=True)}


@app.post("/api/me/orders/clear-canceled")
def customer_clear_canceled(customer: dict[str, Any] = Depends(require_customer)) -> dict[str, Any]:
    with db() as con:
        rows = [dict(r) for r in customer_orders(con, customer) if r["status"] == "CANCELADO"]
    return {"ok": True, "removed": forget_canceled(rows, by_customer=True)}


@app.delete("/api/admin/orders/{order_id}", dependencies=[Depends(require_admin)])
def admin_forget_order(order_id: str) -> dict[str, Any]:
    row = load_order(order_id)
    if not row:
        raise HTTPException(404, "Pedido não encontrado.")
    if row["status"] != "CANCELADO":
        raise HTTPException(400, "Só pedido cancelado pode ser apagado. Cancele antes.")
    return {"ok": True, "removed": forget_canceled([row], by_customer=False)}


@app.post("/api/admin/orders/clear-canceled", dependencies=[Depends(require_admin)])
def admin_clear_canceled() -> dict[str, Any]:
    with db() as con:
        rows = [dict(r) for r in con.execute("SELECT * FROM orders WHERE status='CANCELADO'").fetchall()]
    return {"ok": True, "removed": forget_canceled(rows, by_customer=False)}


@app.get("/api/admin/lgpd/requests", dependencies=[Depends(require_admin)])
def list_privacy_requests() -> list[dict[str, Any]]:
    with db() as con:
        rows = con.execute("SELECT * FROM privacy_requests ORDER BY created_at DESC").fetchall()
    return [
        {**dict(r), "kind_label": LGPD_KINDS.get(r["kind"], r["kind"]),
         "due_at": r["created_at"] + LGPD_DEADLINE_DAYS * 86400}
        for r in rows
    ]


@app.patch("/api/admin/lgpd/requests/{request_id}", dependencies=[Depends(require_admin)])
def update_privacy_request(request_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    status = str(payload.get("status") or "")
    if status not in {"ABERTO", "EM_ANDAMENTO", "CONCLUIDO", "RECUSADO"}:
        raise HTTPException(400, "Situação inválida.")
    with db() as con:
        changed = con.execute(
            "UPDATE privacy_requests SET status=?, answered_at=? WHERE id=?",
            (status, time.time() if status in {"CONCLUIDO", "RECUSADO"} else None, request_id)
        ).rowcount
    if not changed:
        raise HTTPException(404, "Solicitação não encontrada.")
    return {"ok": True}


PG_BACKUP_MSG = ("O banco está no Supabase, que faz o backup sozinho todo dia: veja e restaure em "
                 "Supabase > Database > Backups.")


@app.get("/api/admin/backups", dependencies=[Depends(require_admin)])
def admin_list_backups() -> dict[str, Any]:
    if IS_PG:
        raise HTTPException(400, PG_BACKUP_MSG)
    return {
        "folder": str(BACKUP_DIR), "every_hours": backup_hours(), "keep_days": float(BACKUP_CFG.get("keep_days") or 14),
        "backups": [{"name": p.name, "size": p.stat().st_size, "created_at": p.stat().st_mtime} for p in list_backups()],
    }


@app.post("/api/admin/backups", dependencies=[Depends(require_admin)])
def admin_backup_now() -> dict[str, Any]:
    if IS_PG:
        raise HTTPException(400, PG_BACKUP_MSG)
    try:
        dest = backup_database("manual")
    except Exception as exc:
        raise HTTPException(500, f"Não foi possível fazer o backup: {exc}")
    return {"ok": True, "name": dest.name}


@app.get("/api/admin/backups/{name}", dependencies=[Depends(require_admin)])
def admin_download_backup(name: str):
    # Só nomes no formato dos backups: nada de "../" pra ler outros arquivos.
    path = BACKUP_DIR / name
    if IS_PG or not BACKUP_NAME.fullmatch(name) or not path.is_file():
        raise HTTPException(404, "Backup não encontrado.")
    return FileResponse(path, media_type="application/octet-stream", filename=name)


# ---------- Métricas próprias, anônimas (sem cookie, sem IP, sem consentimento) ----------
# GA e Meta só contam quem aceita os cookies. Aqui fica só "dia, página, total":
# não dá pra saber quem foi, então não é dado pessoal (LGPD, art. 12) e conta
# todo mundo. O Admin cruza com os pedidos do banco pra mostrar o funil real.
METRIC_PAGES = {"visit", "home", "editor", "digital", "profile", "privacidade", "termos", "reembolso", "lgpd"}
BOT_UA = re.compile(r"bot|crawl|spider|slurp|preview|headless|lighthouse|curl|wget|python|scrapy", re.I)


class PageHit(BaseModel):
    page: str


@app.post("/api/metrics/hit", status_code=204)
def metric_hit(payload: PageHit, request: Request):
    if payload.page not in METRIC_PAGES or BOT_UA.search(request.headers.get("user-agent") or ""):
        return
    try:
        # O IP só serve pro limite em memória, nunca é gravado.
        check_rate_limit(f"hit:{client_ip(request)}", 300, 3600, "")
    except HTTPException:
        return
    with db() as con:
        con.execute(
            """INSERT INTO page_hits (day,page,hits) VALUES(?,?,1)
               ON CONFLICT(day,page) DO UPDATE SET hits=page_hits.hits+1""",
            (time.strftime("%Y-%m-%d"), payload.page)
        )


def local_day_sql(col: str) -> str:
    """Dia (AAAA-MM-DD) no fuso da loja de um horário em segundos. No Render o
    relógio do servidor é UTC: o fuso vem da variável TZ (America/Sao_Paulo)."""
    if not IS_PG:
        return f"date({col},'unixepoch','localtime')"
    tz = os.getenv("TZ", "").strip() or "America/Sao_Paulo"
    if not re.fullmatch(r"[A-Za-z_]+(?:/[A-Za-z_+\-]+)*", tz):
        tz = "America/Sao_Paulo"
    return f"to_char(to_timestamp({col}) AT TIME ZONE '{tz}', 'YYYY-MM-DD')"


@app.get("/api/admin/metrics", dependencies=[Depends(require_admin)])
def admin_metrics(days: int = 30) -> dict[str, Any]:
    days = max(1, min(days, 365))
    since_ts = time.time() - days * 86400
    since_day = time.strftime("%Y-%m-%d", time.localtime(since_ts))
    day_expr = local_day_sql("created_at")
    with db() as con:
        hits = [dict(r) for r in con.execute(
            "SELECT day, page, hits FROM page_hits WHERE day >= ? ORDER BY day", (since_day,))]
        orders = [dict(r) for r in con.execute(
            f"""SELECT {day_expr} AS day, sale_type, payment_status, status, total
               FROM orders WHERE created_at >= ?""", (since_ts,))]
        signups = [dict(r) for r in con.execute(
            f"""SELECT {day_expr} AS day, COUNT(*) AS n FROM customers
               WHERE created_at >= ? GROUP BY 1""", (since_ts,))]
    return {"days": days, "since": since_day, "hits": hits, "orders": orders, "signups": signups}


@app.get("/api/artworks")
def list_artworks():
    with db() as con:
        rows = con.execute(
            "SELECT * FROM artworks WHERE active=1 ORDER BY created_at DESC"
        ).fetchall()
    return [dict(r) for r in rows]


@app.post("/api/admin/artworks", dependencies=[Depends(require_admin)])
async def create_artwork(
    name: str = Form(...),
    category: str = Form("Outros"),
    digital_price: float = Form(9.90),
    can_customize: bool = Form(True),
    can_sell_digital: bool = Form(True),
    artwork: UploadFile = File(...),
) -> dict[str, Any]:
    ext = Path(artwork.filename or "").suffix.lower()
    if ext not in {".png", ".jpg", ".jpeg", ".webp"}:
        raise HTTPException(400, "Envie PNG, JPG, JPEG ou WEBP.")

    aid = uuid.uuid4().hex[:12]
    filename = f"{aid}_{safe_name(Path(artwork.filename or '').stem)}{ext}"
    dest = ARTWORKS_DIR / filename

    with dest.open("wb") as f:
        while chunk := await artwork.read(1024 * 1024):
            f.write(chunk)
    try:
        await run_in_threadpool(cloud_put, dest)
    except cloud_storage.StorageError as exc:
        dest.unlink(missing_ok=True)
        raise HTTPException(502, f"Não foi possível guardar a arte no Supabase: {exc}")

    preview_url = f"/media/artworks/{filename}"

    with db() as con:
        con.execute(
            """INSERT INTO artworks
               (id,created_at,name,category,file_path,preview_url,digital_price,
                can_customize,can_sell_digital,active,origin)
               VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
            (
                aid, time.time(), name.strip(), category.strip(), str(dest),
                preview_url, float(digital_price), int(can_customize),
                int(can_sell_digital), 1, "ADMIN"
            )
        )

    return {"ok": True, "id": aid, "preview_url": preview_url}


@app.get("/api/shirt-mockups")
def list_shirt_mockups():
    with db() as con:
        rows = con.execute("SELECT * FROM shirt_mockups ORDER BY created_at DESC").fetchall()
    return [dict(r) for r in rows]


@app.post("/api/admin/shirt-mockups", dependencies=[Depends(require_admin)])
async def create_shirt_mockup(
    model_id: str = Form(...),
    color: str = Form(...),
    side: str = Form("FRONT"),
    print_x: float = Form(30),
    print_y: float = Form(28),
    print_w: float = Form(40),
    print_h: float = Form(45),
    photo: UploadFile = File(...),
) -> dict[str, Any]:
    valid_models = {m["id"] for m in CONFIG.get("shirt_models", [])}
    if model_id not in valid_models:
        raise HTTPException(400, "Modelo inválido.")
    if color not in set(CONFIG.get("shirt_colors", [])):
        raise HTTPException(400, "Cor inválida.")
    side = side.strip().upper()
    if side not in {"FRONT", "BACK"}:
        raise HTTPException(400, "Lado inválido (use FRONT ou BACK).")
    for label, v in (("print_x", print_x), ("print_y", print_y), ("print_w", print_w), ("print_h", print_h)):
        if v < 0 or v > 100:
            raise HTTPException(400, f"{label} deve estar entre 0 e 100.")

    ext = Path(photo.filename or "").suffix.lower()
    if ext not in {".png", ".jpg", ".jpeg", ".webp"}:
        raise HTTPException(400, "Envie PNG, JPG, JPEG ou WEBP.")

    mid = uuid.uuid4().hex[:12]
    filename = f"{mid}_{safe_name(model_id)}_{safe_name(color)}_{side.lower()}{ext}"
    dest = MOCKUPS_DIR / filename
    with dest.open("wb") as f:
        while chunk := await photo.read(1024 * 1024):
            f.write(chunk)
    try:
        await run_in_threadpool(cloud_put, dest)
    except cloud_storage.StorageError as exc:
        dest.unlink(missing_ok=True)
        raise HTTPException(502, f"Não foi possível guardar a foto no Supabase: {exc}")
    preview_url = f"/media/mockups/{filename}"

    with db() as con:
        # Só uma foto ativa por combinação modelo+cor+lado — subir de
        # novo substitui a anterior (e apaga o arquivo antigo do disco).
        old = con.execute(
            "SELECT file_path FROM shirt_mockups WHERE model_id=? AND color=? AND side=?",
            (model_id, color, side)
        ).fetchall()
        for row in old:
            Path(row["file_path"]).unlink(missing_ok=True)
            cloud_delete(row["file_path"])
        con.execute("DELETE FROM shirt_mockups WHERE model_id=? AND color=? AND side=?", (model_id, color, side))
        con.execute(
            """INSERT INTO shirt_mockups
               (id,created_at,model_id,color,side,file_path,preview_url,print_x,print_y,print_w,print_h)
               VALUES(?,?,?,?,?,?,?,?,?,?,?)""",
            (mid, time.time(), model_id, color, side, str(dest), preview_url, print_x, print_y, print_w, print_h)
        )

    return {"ok": True, "id": mid, "preview_url": preview_url}


@app.delete("/api/admin/shirt-mockups/{mockup_id}", dependencies=[Depends(require_admin)])
def delete_shirt_mockup(mockup_id: str):
    with db() as con:
        row = con.execute("SELECT * FROM shirt_mockups WHERE id=?", (mockup_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Mockup não encontrado.")
        Path(row["file_path"]).unlink(missing_ok=True)
        cloud_delete(row["file_path"])
        con.execute("DELETE FROM shirt_mockups WHERE id=?", (mockup_id,))
    return {"ok": True}


@app.patch("/api/admin/shirt-mockups/{mockup_id}/area", dependencies=[Depends(require_admin)])
def update_shirt_mockup_area(mockup_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    fields: dict[str, float] = {}
    for key in ("print_x", "print_y", "print_w", "print_h"):
        if key not in payload:
            raise HTTPException(400, f"Falta o campo {key}.")
        try:
            value = float(payload[key])
        except (TypeError, ValueError):
            raise HTTPException(400, f"{key} inválido.")
        if not 0 <= value <= 100:  # também recusa NaN
            raise HTTPException(400, f"{key} deve estar entre 0 e 100.")
        fields[key] = value
    with db() as con:
        row = con.execute("SELECT id FROM shirt_mockups WHERE id=?", (mockup_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Mockup não encontrado.")
        con.execute(
            "UPDATE shirt_mockups SET print_x=?, print_y=?, print_w=?, print_h=? WHERE id=?",
            (fields["print_x"], fields["print_y"], fields["print_w"], fields["print_h"], mockup_id)
        )
    return {"ok": True}


def company_viewer(request: Request, x_customer_token: str | None = Header(None),
                   x_admin_token: str | None = Header(None)) -> bool:
    """Pode ver as pastas só da empresa: Admin logado ou conta interna."""
    if admin_from_headers(request, x_admin_token):
        return True
    customer = customer_from_token(x_customer_token)
    return bool(customer and customer.get("internal"))


def lib_thumb_sig(art_id: str, exp: int) -> str:
    return hmac.new(mail_secret(), f"libthumb:{art_id}:{exp}".encode(), "sha256").hexdigest()[:24]


def lib_thumb_url(art_id: str) -> str:
    """Miniatura de arte da empresa: a <img> não manda o login, então o link vem
    assinado e vale até o fim do dia seguinte (o mesmo link o dia todo, pro cache)."""
    exp = (int(time.time() // 86400) + 2) * 86400
    return f"/api/library/arts/{art_id}/thumb?e={exp}&s={lib_thumb_sig(art_id, exp)}"


def with_private_thumb(row: dict[str, Any], art_id: str) -> dict[str, Any]:
    if row.pop("private", 0):
        row["thumb"] = lib_thumb_url(art_id)
    return row


@app.get("/api/library")
def get_library(company: bool = Depends(company_viewer)) -> dict[str, Any]:
    """Os dois lados e as pastas de cada um, com a quantidade de artes (as artes vêm por pasta).
    Pasta só da empresa só aparece para Admin e conta interna."""
    with db() as con:
        rows = con.execute(
            f"""SELECT c.*, COALESCE(c.private,0) AS private,
                       (SELECT COUNT(*) FROM library_arts a WHERE a.category_id=c.id) AS art_count
               FROM library_categories c {'' if company else 'WHERE COALESCE(c.private,0)=0'}
               ORDER BY lower(c.name)"""
        ).fetchall()
    return {"categories": [dict(r) for r in rows]}


@app.get("/api/library/categories/{category_id}/arts")
def get_library_arts(category_id: str, company: bool = Depends(company_viewer)) -> list[dict[str, Any]]:
    with db() as con:
        cat = con.execute("SELECT COALESCE(private,0) AS private FROM library_categories WHERE id=?",
                          (category_id,)).fetchone()
        if cat and cat["private"] and not company:
            raise HTTPException(404, "Pasta não encontrada.")
        rows = con.execute(
            "SELECT id, name, created_at FROM library_arts WHERE category_id=? ORDER BY created_at DESC",
            (category_id,)
        ).fetchall()
    private = bool(cat and cat["private"])
    return [{**dict(r), **({"thumb": lib_thumb_url(r["id"])} if private else {})} for r in rows]


@app.get("/api/library/arts/{art_id}/thumb")
def library_art_thumb(request: Request, art_id: str, e: int = 0, s: str = "",
                      x_admin_token: str | None = Header(None)):
    art = library_art(art_id)
    if art["private"]:
        signed = e > time.time() and hmac.compare_digest(s.encode(), lib_thumb_sig(art_id, e).encode())
        if not signed and not admin_from_headers(request, x_admin_token):
            raise HTTPException(404, "Arte não encontrada.")
    try:
        path = library_preview(art)
    except ThumbTooBig:
        # Arte grande demais para o servidor: prévia provisória, sem cache, até o
        # navegador do Admin mandar a miniatura (POST .../thumb).
        return FileResponse(THUMB_PLACEHOLDER, media_type="image/webp",
                            headers={"Cache-Control": "no-store", "X-Thumb-Missing": "1"})
    cache = "private, max-age=86400" if art["private"] else "max-age=86400"
    return FileResponse(path, media_type="image/webp", headers={"Cache-Control": cache})


@app.get("/api/admin/library/missing-thumbs", dependencies=[Depends(require_admin)])
def library_missing_thumbs() -> dict[str, Any]:
    """Artes sem miniatura guardada (o painel do Admin completa pelo navegador)."""
    with db() as con:
        rows = con.execute("SELECT id, name FROM library_arts ORDER BY created_at").fetchall()
    if STORE:
        have = {f["name"] for f in STORE.list_files(DIGITAL_CACHE_DIR)}
    else:
        have = {p.name for p in DIGITAL_CACHE_DIR.glob("*.webp")}
    return {"missing": [{"id": r["id"], "name": r["name"]} for r in rows
                        if f"lib_{r['id']}_{THUMB_PX}.webp" not in have]}


@app.post("/api/admin/library/arts/{art_id}/thumb", dependencies=[Depends(require_admin)])
async def upload_library_thumb(art_id: str, thumb: UploadFile = File(...)) -> dict[str, Any]:
    """Miniatura feita no navegador do Admin (a arte original é grande demais pro servidor)."""
    library_art(art_id)  # 404 se não existe
    data = await thumb.read(3 * 1024 * 1024 + 1)
    if len(data) > 3 * 1024 * 1024:
        raise HTTPException(400, "Miniatura grande demais.")
    import io
    try:
        with Image.open(io.BytesIO(data)) as im:
            if im.width > 1200 or im.height > 1200:
                raise HTTPException(400, "Miniatura grande demais.")
            small = im.convert("RGBA")
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(400, "Arquivo de miniatura inválido.")
    small.thumbnail((THUMB_PX, THUMB_PX), Image.Resampling.LANCZOS)
    dest = DIGITAL_CACHE_DIR / f"lib_{art_id}_{THUMB_PX}.webp"
    small.save(dest, "WEBP", quality=88)
    try:
        cloud_put(dest)
    except cloud_storage.StorageError as exc:
        print(f"[storage] miniatura não salva: {exc}")
    return {"ok": True}


def admin_from_headers(request: Request, x_admin_token: str | None) -> dict[str, Any] | None:
    """Admin logado (com o 2FA em dia), ou None. Não acusa erro: serve pra rota
    que aceita cliente OU admin."""
    if not x_admin_token:
        return None
    try:
        staff = staff_from_request(request, x_admin_token, None, None)
    except HTTPException:
        return None
    if staff["role"] != "admin" or (admin_2fa_required() and not staff_has_2fa(staff["user"])):
        return None
    return staff


def require_buyer(request: Request, x_customer_token: str | None = Header(None),
                  x_admin_token: str | None = Header(None)) -> dict[str, Any]:
    """Quem pode criar pedido: cliente logado, ou Admin logado sem conta de
    cliente (pedido de teste, aprovado sem cobrança em admin_test_pay)."""
    customer = customer_from_token(x_customer_token)
    if customer:
        return customer
    admin = admin_from_headers(request, x_admin_token)
    if not admin:
        raise HTTPException(401, "Entre na sua conta de novo.")
    # Não é uma conta de cliente: o id só separa os envios e o limite de pedidos.
    return {"id": "admin-" + re.sub(r"[^A-Za-z0-9_-]", "_", admin["user"]), "premium_until": 0}


def require_art_viewer(request: Request, x_customer_token: str | None = Header(None),
                       x_admin_token: str | None = Header(None)) -> dict[str, Any]:
    """Cliente logado ou Admin logado: quem pode abrir o arquivo de uma arte."""
    admin = admin_from_headers(request, x_admin_token)
    customer = customer_from_token(x_customer_token)
    if not admin and not customer:
        raise HTTPException(401, "Entre na sua conta de novo.")
    return {"admin": admin, "customer": customer}


@app.get("/api/library/arts/{art_id}/file")
def library_art_file(art_id: str, download: bool = False, viewer: dict[str, Any] = Depends(require_art_viewer)):
    """Arquivo original (pra baixar ou usar no editor). Precisa de conta, e a
    premium precisa do premium ativo. Cada download fica registrado com o cliente.
    Admin logado abre tudo, como se fosse premium (é como ele testa as artes)."""
    admin, customer = viewer["admin"], viewer["customer"]
    art = library_art(art_id)
    if art["private"] and not admin and not (customer and customer.get("internal")):
        raise HTTPException(404, "Arte não encontrada.")  # pasta só da empresa
    if art["access"] == "premium" and not admin and not premium_active(customer):
        raise HTTPException(403, "Essa arte é premium. Assine o premium para baixar e usar.")
    path = Path(art["file_path"])
    if not cloud_get(path):
        raise HTTPException(404, "Arquivo da arte não encontrado.")
    if not download:
        return FileResponse(path)
    if customer:  # download de teste do admin, sem conta de cliente, não entra na contagem
        with db() as con:
            con.execute(
                "INSERT INTO digital_downloads (created_at,customer_id,art_id,art_name) VALUES(?,?,?,?)",
                (time.time(), customer["id"], art_id, art["name"])
            )
    return FileResponse(path, filename=f"{art['name']}{path.suffix}")


@app.post("/api/admin/library/categories", dependencies=[Depends(require_admin)])
def create_library_category(payload: dict[str, Any]) -> dict[str, Any]:
    """Nova pasta dentro de um dos lados. O acesso da pasta é o do lado."""
    name = str(payload.get("name") or "").strip()
    side = str(payload.get("parent_id") or "")
    if not name:
        raise HTTPException(400, "Informe o nome.")
    if side not in LIBRARY_SIDES:
        raise HTTPException(400, "Escolha o lado: Grátis ou Premium.")
    cid = uuid.uuid4().hex[:12]
    with db() as con:
        con.execute(
            "INSERT INTO library_categories (id,created_at,name,parent_id,access) VALUES(?,?,?,?,?)",
            (cid, time.time(), name, side, side)
        )
    return {"ok": True, "id": cid}


@app.patch("/api/admin/library/categories/{category_id}", dependencies=[Depends(require_admin)])
def update_library_category(category_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    """Renomeia a pasta, passa ela para o outro lado (as artes mudam de acesso junto)
    ou marca/desmarca como só da empresa (private)."""
    if category_id in LIBRARY_SIDES:
        raise HTTPException(400, "Os lados Grátis e Premium são fixos.")
    fields: dict[str, Any] = {}
    if "private" in payload:
        fields["private"] = 1 if payload["private"] else 0
    if "name" in payload:
        fields["name"] = str(payload["name"] or "").strip()
        if not fields["name"]:
            raise HTTPException(400, "Informe o nome.")
    if "parent_id" in payload:
        side = str(payload["parent_id"] or "")
        if side not in LIBRARY_SIDES:
            raise HTTPException(400, "Lado inválido.")
        fields["parent_id"] = fields["access"] = side
    if not fields:
        raise HTTPException(400, "Nada para alterar.")
    with db() as con:
        changed = con.execute(
            f"UPDATE library_categories SET {', '.join(f'{k}=?' for k in fields)} WHERE id=?",
            (*fields.values(), category_id)
        ).rowcount
    if not changed:
        raise HTTPException(404, "Pasta não encontrada.")
    return {"ok": True}


@app.delete("/api/admin/library/categories/{category_id}", dependencies=[Depends(require_admin)])
def delete_library_category(category_id: str) -> dict[str, Any]:
    """Apaga a pasta e todas as artes dela (com os arquivos). Os lados não saem."""
    if category_id in LIBRARY_SIDES:
        raise HTTPException(400, "Os lados Grátis e Premium são fixos.")
    with db() as con:
        if not con.execute("SELECT 1 FROM library_categories WHERE id=?", (category_id,)).fetchone():
            raise HTTPException(404, "Pasta não encontrada.")
        arts = con.execute("SELECT id, file_path FROM library_arts WHERE category_id=?", (category_id,)).fetchall()
        con.execute("DELETE FROM library_arts WHERE category_id=?", (category_id,))
        con.execute("DELETE FROM library_categories WHERE id=?", (category_id,))
    for art in arts:
        remove_library_files(art["id"], art["file_path"])
    return {"ok": True, "deleted_arts": len(arts)}


@app.post("/api/admin/library/arts", dependencies=[Depends(require_admin)])
async def upload_library_arts(
    category_id: str = Form(...),
    files: list[UploadFile] = File(...),
) -> dict[str, Any]:
    """Envio de várias artes de uma vez. O nome da arte é o nome do arquivo."""
    with db() as con:
        folder = con.execute("SELECT parent_id FROM library_categories WHERE id=?", (category_id,)).fetchone()
    if not folder:
        raise HTTPException(404, "Pasta não encontrada.")
    if not folder["parent_id"]:
        raise HTTPException(400, "Envie as artes para uma pasta, não direto no lado.")
    saved, skipped = 0, []
    saved_ids: list[dict[str, str]] = []
    for upload in files:
        filename = upload.filename or ""
        ext = Path(filename).suffix.lower()
        if ext not in LIBRARY_EXTS:
            skipped.append(filename)
            continue
        aid = uuid.uuid4().hex[:12]
        dest = LIBRARY_DIR / f"{aid}{ext}"
        with dest.open("wb") as f:
            while chunk := await upload.read(1024 * 1024):
                f.write(chunk)
        try:
            with Image.open(dest) as im:
                im.verify()  # extensão de imagem, mas o conteúdo não é
        except Exception:
            dest.unlink(missing_ok=True)
            skipped.append(filename)
            continue
        try:
            await run_in_threadpool(cloud_put, dest)
        except cloud_storage.StorageError as exc:
            print(f"[storage] {filename}: {exc}")
            dest.unlink(missing_ok=True)
            skipped.append(filename)
            continue
        with db() as con:
            con.execute(
                "INSERT INTO library_arts (id,created_at,category_id,name,file_path) VALUES(?,?,?,?,?)",
                (aid, time.time(), category_id, Path(filename).stem.strip() or "Sem título", str(dest))
            )
        saved += 1
        saved_ids.append({"id": aid, "filename": filename})
    return {"ok": True, "saved": saved, "skipped": skipped, "ids": saved_ids}


@app.delete("/api/admin/library/arts/{art_id}", dependencies=[Depends(require_admin)])
def delete_library_art(art_id: str) -> dict[str, Any]:
    with db() as con:
        row = con.execute("SELECT file_path FROM library_arts WHERE id=?", (art_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Arte não encontrada.")
        con.execute("DELETE FROM library_arts WHERE id=?", (art_id,))
    remove_library_files(art_id, row["file_path"])
    return {"ok": True}


@app.post("/api/premium/subscribe")
def subscribe_premium(
    request: Request, payload: dict[str, Any] | None = None,
    customer: dict[str, Any] = Depends(require_customer),
) -> dict[str, Any]:
    """Gera o pedido do plano premium. O acesso só é liberado quando o
    pagamento é aprovado (finish_paid_order)."""
    check_order_rate_limit(customer)
    cfg = digital_cfg()
    price = round(float(cfg.get("premium_price_month") or 0), 2)
    if price <= 0:
        raise HTTPException(503, "Preço do premium não configurado.")
    days = int(cfg.get("premium_days") or 30)
    oid = uuid.uuid4().hex[:12]
    order_number = next_order_number()
    data: dict[str, Any] = {
        "sale_type": "PREMIUM_SUB",
        "customer": {"name": customer["full_name"], "email": customer["email"], "whatsapp": customer["phone"]},
        "customer_id": customer["id"],
        "premium_days": days,
        "total": price,
        "created_at": time.strftime("%Y-%m-%d %H:%M:%S"),
        "tracking": clean_tracking((payload or {}).get("tracking"), request),
    }
    for attempt in range(2):
        data["order_number"] = order_number
        try:
            with db() as con:
                con.execute(
                    """INSERT INTO orders
                       (id,order_number,created_at,customer_name,customer_email,
                        customer_whatsapp,sale_type,status,payment_status,total,
                        folder_path,production_drop_path,data_json,customer_id)
                       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (
                        oid, order_number, time.time(), customer["full_name"], customer["email"],
                        customer["phone"], "PREMIUM_SUB", "AGUARDANDO_PAGAMENTO", "PENDING", price,
                        "", None, json.dumps(data, ensure_ascii=False), customer["id"]
                    )
                )
            break
        except dbcompat.IntegrityError:
            # Mesmo caso do create_order: número repetido no mesmo segundo.
            if attempt:
                raise
            order_number = f"{order_number}-{uuid.uuid4().hex[:4]}"
    if customer.get("internal"):  # conta interna: premium liberado sem cobrança
        mark_order_paid(oid, "INTERNO", "interno")
        return {"ok": True, "id": oid, "order_number": order_number, "total": price, "days": days, "internal": True}
    return {"ok": True, "id": oid, "order_number": order_number, "total": price, "days": days}


@app.post("/api/ai/generate")
def ai_generate(payload: dict[str, Any], customer: dict[str, Any] = Depends(require_customer)) -> dict[str, Any]:
    """Cada geração custa na conta da OpenAI: só com login, e com limite por
    minuto e por dia em cada conta (ai_daily_limit no config.json)."""
    prompt = str(payload.get("prompt", "")).strip()
    if not prompt:
        raise HTTPException(400, "Descreva a arte.")
    if len(prompt) > 500:
        raise HTTPException(400, "Descrição muito longa (máximo 500 caracteres).")

    api_key = os.getenv("OPENAI_API_KEY")
    if not api_key:
        raise HTTPException(503, "IA não configurada no .env.")

    minute_key = f"ai:{customer['id']}"
    check_rate_limit(minute_key, 6, 60, "Muitas gerações por IA em pouco tempo. Aguarde um minuto.", record=False)
    daily = int(CONFIG.get("ai_daily_limit") or 20)
    check_rate_limit(f"ai-day:{customer['id']}", daily, 86400,
                     f"Você chegou ao limite de {daily} artes por IA hoje. Tente de novo amanhã.")
    record_hit(minute_key)

    try:
        from openai import OpenAI
        client = OpenAI(api_key=api_key)
        model = os.getenv("OPENAI_IMAGE_MODEL", "gpt-image-2")

        response = client.images.generate(
            model=model,
            prompt=(
                "Arte para estampa DTF de camiseta. Somente a arte, sem camiseta, "
                "sem mockup e com fundo transparente. "
                f"Descrição: {prompt}"
            ),
            size="1024x1024",
            quality="medium",
            background="transparent",
        )

        if not response.data:
            raise RuntimeError("A API não retornou a imagem.")

        item = response.data[0]
        image_bytes = base64.b64decode(item.b64_json) if item.b64_json else None

        if not image_bytes:
            raise RuntimeError("A API não retornou a imagem.")

        gid = uuid.uuid4().hex[:12]
        dest = GENERATED_DIR / f"{gid}.png"
        dest.write_bytes(image_bytes)
        cloud_put(dest)

        return {"ok": True, "url": f"/media/generated/{gid}.png", "model": model}
    except Exception as exc:
        raise HTTPException(500, f"Falha ao gerar imagem: {exc}")


# ---------- Envio direto das artes pro Supabase ----------
# Uma chapa de DTF chega a 500 MB. Em vez de passar pelo servidor do site
# (o proxy do Render pode recusar envios grandes, e o disco dele é
# temporário), o navegador pede aqui links de envio assinados e manda cada
# arquivo direto pro Storage, numa pasta provisória do cliente. Depois cria
# o pedido mandando só o "token" dessa pasta: o servidor confere os
# arquivos e move pra pasta do pedido, sem baixar nada.
# Campo do formulário -> (nome do arquivo no pedido, chave no pedido.json).
ORDER_FILE_FIELDS = {
    "design": (None, "production_art"),  # ARTE_PRODUCAO (chapa) ou ARTE_PRODUCAO_FRENTE
    "design_back": ("ARTE_PRODUCAO_COSTAS", "production_art_back"),
    "design_sleeve_right": ("ARTE_PRODUCAO_MANGA_DIREITA", "production_art_sleeve_right"),
    "design_sleeve_left": ("ARTE_PRODUCAO_MANGA_ESQUERDA", "production_art_sleeve_left"),
    "placement_front": ("POSICAO_FRENTE", "placement_front"),
    "placement_back": ("POSICAO_COSTAS", "placement_back"),
}
UPLOAD_TOKEN = re.compile(r"\d{10}-[0-9a-f]{16}")
# Somente DTF: cada arte da chapa vai também separada, no arquivo original do
# cliente (source_1, source_2...). Vira ORIGINAL_01.pdf etc. na pasta do pedido.
SOURCE_FIELD = re.compile(r"source_([1-9]\d?)")
SOURCE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".tif", ".tiff", ".pdf"}
SOURCE_FORMATS = {".pdf": "pdf", ".tif": "tiff", ".tiff": "tiff"}  # o resto conta como png


def source_ext(value: Any) -> str:
    ext = str(value or "").lower()
    if not ext.startswith("."):
        ext = "." + ext
    if ext not in SOURCE_EXTS:
        raise HTTPException(400, "Use arquivos PNG, PDF, TIFF, JPG ou WEBP.")
    return ext


def note_source_file(data: dict[str, Any], number: int, file_name: str):
    """Anota no pedido qual arquivo original é de cada arte da chapa."""
    sources = data.get("sources")
    if isinstance(sources, list) and 0 < number <= len(sources) and isinstance(sources[number - 1], dict):
        sources[number - 1]["file"] = file_name
        sources[number - 1]["format"] = SOURCE_FORMATS.get(Path(file_name).suffix.lower(), "png")
UPLOAD_MAX_AGE = 86400  # pasta provisória esquecida (pedido desistido) some depois de 1 dia


def max_upload_mb() -> int:
    """Tamanho máximo de cada arquivo. No Supabase o limite é do plano (50 MB
    no grátis): STORAGE_MAX_MB no ambiente. Acima dele o Storage recusa o envio
    com um erro que o cliente não entende; aqui ele vê o limite antes de enviar."""
    limit = int(CONFIG.get("max_upload_mb") or 600)
    if STORE:
        limit = min(limit, int(os.getenv("STORAGE_MAX_MB", "50") or 50))
    return limit


def staged_ext(field: str) -> str:
    return ".jpg" if field.startswith("placement") else ".png"


def staging_prefix(customer_id: str, token: str = "") -> str:
    return f"uploads/{customer_id}" + (f"/{token}" if token else "")


def cleanup_staged_uploads(customer_id: str, max_age: float = UPLOAD_MAX_AGE):
    """Apaga as pastas provisórias do cliente mais velhas que max_age (0 = todas)."""
    if not STORE:
        return
    try:
        for token in STORE.list_folders(staging_prefix(customer_id)):
            if UPLOAD_TOKEN.fullmatch(token) and time.time() - int(token.split("-")[0]) >= max_age:
                STORE.delete_dir(prefix_key=staging_prefix(customer_id, token))
    except cloud_storage.StorageError as exc:
        print(f"[storage] limpeza de envios: {exc}")


def image_info_bytes(head: bytes) -> dict[str, int | bool | None]:
    """Igual ao image_info, lendo só o começo do arquivo."""
    import io
    result: dict[str, int | bool | None] = {"width_px": None, "height_px": None, "has_alpha": None}
    try:
        with Image.open(io.BytesIO(head)) as im:
            result["width_px"], result["height_px"] = im.size
            result["has_alpha"] = im.mode in ("RGBA", "LA") or (im.mode == "P" and "transparency" in im.info)
    except Exception:
        pass
    return result


class UploadRequest(BaseModel):
    files: list[dict[str, Any]]


@app.post("/api/orders/uploads")
def create_order_uploads(payload: UploadRequest, buyer: dict[str, Any] = Depends(require_buyer)) -> dict[str, Any]:
    if not STORE:
        raise HTTPException(503, "Envio direto não configurado neste servidor.")
    check_rate_limit(f"uploads:{buyer['id']}", 30, 3600,
                     "Muitos envios em pouco tempo. Aguarde um pouco e tente de novo.")
    max_mb = max_upload_mb()
    fields: dict[str, str] = {}  # campo -> extensão
    if len(payload.files) > len(ORDER_FILE_FIELDS) + 99:
        raise HTTPException(400, "Artes demais num pedido só.")
    for f in payload.files:
        field = str(f.get("field") or "")
        if field in fields or not (field in ORDER_FILE_FIELDS or SOURCE_FIELD.fullmatch(field)):
            raise HTTPException(400, "Arquivo do pedido inválido.")
        if int(f.get("size") or 0) > max_mb * 1024 * 1024:
            raise HTTPException(413, f"Arquivo grande demais (máximo {max_mb} MB).")
        fields[field] = source_ext(f.get("ext")) if field.startswith("source_") else staged_ext(field)
    if not fields:
        raise HTTPException(400, "Nenhum arquivo para enviar.")
    cleanup_staged_uploads(buyer["id"])
    token = f"{int(time.time())}-{secrets.token_hex(8)}"
    try:
        urls = {
            field: STORE.signed_upload_url(f"{staging_prefix(buyer['id'], token)}/{field}{ext}")
            for field, ext in fields.items()
        }
    except cloud_storage.StorageError as exc:
        print(f"[storage] {exc}")
        raise HTTPException(502, "Não foi possível preparar o envio das artes. Tente de novo em instantes.")
    return {"token": token, "urls": urls}


def take_staged_files(buyer_id: str, token: str, folder: Path, sale_type: str, data: dict[str, Any]):
    """Move os arquivos que o navegador mandou pro Storage (pasta provisória)
    pra pasta do pedido e anota tamanho/transparência no pedido, como o
    envio pelo formulário fazia. Roda numa thread (só chamadas de rede)."""
    assert STORE
    if not UPLOAD_TOKEN.fullmatch(token):
        raise HTTPException(400, "Envio das artes inválido. Tente de novo.")
    max_mb = max_upload_mb()
    dpi = int(CONFIG.get("dpi") or 300)
    staged = {Path(f["name"]).stem: f for f in STORE.list_files(prefix_key=staging_prefix(buyer_id, token))}
    if not staged:
        raise HTTPException(400, "As artes não chegaram ao servidor. Tente finalizar o pedido de novo.")
    for field, (base_name, data_key) in ORDER_FILE_FIELDS.items():
        item = staged.get(field)
        if not item:
            continue
        if field.endswith("sleeve_right") or field.endswith("sleeve_left"):
            if not SLEEVES_ENABLED:
                raise HTTPException(400, "Estampa na manga está desativada no momento.")
        if item["size"] > max_mb * 1024 * 1024:
            raise HTTPException(413, f"Arquivo grande demais (máximo {max_mb} MB).")
        if base_name is None:
            base_name = "ARTE_PRODUCAO" if sale_type in DTF_SHEET_TYPES else "ARTE_PRODUCAO_FRENTE"
        dest = folder / f"{base_name}{staged_ext(field)}"
        head = STORE.read_head(item["key"])
        if dest.suffix == ".png" and png_with_dpi(head, dpi) != head:
            # O navegador já grava o DPI antes de enviar; isto é só pra uma
            # página antiga em cache: baixa, corrige e sobe de novo.
            local = folder / f".{field}.tmp"
            STORE.download(local, item["key"])
            with local.open("rb") as src, dest.open("wb") as out:
                out.write(png_with_dpi(src.read(1024 * 1024), dpi))
                shutil.copyfileobj(src, out, 1024 * 1024)
            local.unlink(missing_ok=True)
            STORE.upload(dest)
            STORE.delete_keys([item["key"]])
            dest.unlink(missing_ok=True)  # o Storage é a cópia que vale
            head = png_with_dpi(head, dpi)
        else:
            STORE.move(item["key"], STORE.key_for(dest))
        data[data_key] = {"file": dest.name, **image_info_bytes(head)}
    if sale_type not in DTF_SHEET_TYPES:
        return
    for stem, item in staged.items():
        m = SOURCE_FIELD.fullmatch(stem)
        if not m:
            continue
        if item["size"] > max_mb * 1024 * 1024:
            raise HTTPException(413, f"Arquivo grande demais (máximo {max_mb} MB).")
        number = int(m.group(1))
        dest = folder / f"ORIGINAL_{number:02d}{source_ext(Path(item['name']).suffix)}"
        STORE.move(item["key"], STORE.key_for(dest))
        note_source_file(data, number, dest.name)


@app.post("/api/orders")
async def create_order(
    request: Request,
    order_json: str = Form(...),
    design: UploadFile | None = File(None),
    design_back: UploadFile | None = File(None),
    design_sleeve_right: UploadFile | None = File(None),
    design_sleeve_left: UploadFile | None = File(None),
    placement_front: UploadFile | None = File(None),
    placement_back: UploadFile | None = File(None),
    upload_token: str | None = Form(None),
    cart: str | None = Form(None),
    buyer: dict[str, Any] = Depends(require_buyer),
) -> dict[str, Any]:
    # Dono do pedido (aparece em "Minha conta"). Antes o login era exigido só
    # no navegador: qualquer um podia mandar pedidos com arquivos enormes
    # direto pra API e encher o disco do servidor.
    check_order_rate_limit(buyer)
    try:
        data = json.loads(order_json)
    except json.JSONDecodeError:
        raise HTTPException(400, "Pedido inválido.")

    customer = data.get("customer", {})
    name = str(customer.get("name", "")).strip()
    if not name:
        raise HTTPException(400, "Informe o nome.")

    sale_type = str(data.get("sale_type", "")).strip()
    if sale_type not in {
        "DTF_ONLY", "DTF_UV", "DTF_PLUS_SHIRT", "FINISHED_SHIRT", "DIGITAL_ART"
    }:
        raise HTTPException(400, "Modalidade inválida.")
    if sale_type in DISABLED_SALE_TYPES:
        raise HTTPException(400, "Essa modalidade está desativada no momento.")
    if not SLEEVES_ENABLED and any(u is not None and u.filename for u in (design_sleeve_right, design_sleeve_left)):
        raise HTTPException(400, "Estampa na manga está desativada no momento.")

    # cart=1: o item vai pro carrinho (tabela cart_items) e só vira pedido, com
    # número, quando o cliente fecha o carrinho (cart_checkout).
    in_cart = bool(cart)
    if in_cart:
        with db() as con:
            if con.execute("SELECT COUNT(*) FROM cart_items WHERE customer_id=?", (buyer["id"],)).fetchone()[0] >= CART_MAX_ITEMS:
                raise HTTPException(400, f"O carrinho aceita até {CART_MAX_ITEMS} itens. Finalize ou remova algum.")
    oid = uuid.uuid4().hex[:12]
    order_number = f"CARRINHO-{oid}" if in_cart else next_order_number()
    folder = ORDERS_DIR / f"{order_number}__{safe_name(name)}"
    try:
        folder.mkdir(parents=True)
    except FileExistsError:
        # Pasta que sobrou de um pedido apagado do banco, ou outro pedido com
        # o mesmo nome no mesmo segundo: antes isso virava erro 500.
        order_number = f"{order_number}-{oid[:4]}"
        folder = ORDERS_DIR / f"{order_number}__{safe_name(name)}"
        folder.mkdir(parents=True)

    digital_artwork_row = None
    if sale_type == "DIGITAL_ART":
        digital_id = str(data.get("digital_artwork_id", "")).strip()
        if not digital_id:
            shutil.rmtree(folder, ignore_errors=True)
            raise HTTPException(400, "Arte digital não informada.")
        with db() as con:
            row = con.execute(
                "SELECT * FROM artworks WHERE id=? AND active=1", (digital_id,)
            ).fetchone()
        if not row:
            shutil.rmtree(folder, ignore_errors=True)
            raise HTTPException(404, "Arte digital não encontrada.")
        digital_artwork_row = dict(row)

    try:
        if upload_token:
            if not STORE:
                raise HTTPException(400, "Envio direto não configurado neste servidor.")
            await run_in_threadpool(take_staged_files, buyer["id"], upload_token, folder, sale_type, data)
        if design is not None and design.filename:
            ext = Path(design.filename).suffix.lower() or ".png"
            # Na camiseta o "design" é a frente; no Somente DTF é a chapa.
            front_name = "ARTE_PRODUCAO" if sale_type in DTF_SHEET_TYPES else "ARTE_PRODUCAO_FRENTE"
            design_path = folder / f"{front_name}{ext}"
            await save_upload(design, design_path)

            data["production_art"] = {
                "file": design_path.name,
                **image_info(design_path),
            }

        # Verso e mangas: cada arte vira um arquivo ARTE_PRODUCAO_* na pasta
        # do pedido (o prefixo faz ela ir junto pra pasta de produção).
        # POSICAO_* é a foto da camisa com a arte no lugar, pra quem estampa.
        extra_arts = (
            (design_back, "ARTE_PRODUCAO_COSTAS", "production_art_back"),
            (design_sleeve_right, "ARTE_PRODUCAO_MANGA_DIREITA", "production_art_sleeve_right"),
            (design_sleeve_left, "ARTE_PRODUCAO_MANGA_ESQUERDA", "production_art_sleeve_left"),
            (placement_front, "POSICAO_FRENTE", "placement_front"),
            (placement_back, "POSICAO_COSTAS", "placement_back"),
        )
        for upload, base_name, data_key in extra_arts:
            if upload is None or not upload.filename:
                continue
            ext_x = Path(upload.filename).suffix.lower() or ".png"
            art_path = folder / f"{base_name}{ext_x}"
            await save_upload(upload, art_path)
            data[data_key] = {
                "file": art_path.name,
                **image_info(art_path),
            }

        if sale_type in DTF_SHEET_TYPES and not upload_token:
            form = await request.form()
            for key, upload in form.multi_items():
                m = SOURCE_FIELD.fullmatch(key)
                if not m or not hasattr(upload, "filename") or not upload.filename:
                    continue
                number = int(m.group(1))
                dest = folder / f"ORIGINAL_{number:02d}{source_ext(Path(upload.filename).suffix)}"
                await save_upload(upload, dest)
                note_source_file(data, number, dest.name)

        if digital_artwork_row:
            # A venda de arte digital não tinha o arquivo comprado
            # copiado pro pedido — o cliente pagava e não recebia nada.
            src = Path(digital_artwork_row["file_path"])
            ext = src.suffix.lower() or ".png"
            digital_dest = folder / f"ARTE_DIGITAL{ext}"
            if await run_in_threadpool(cloud_get, src):
                shutil.copy2(src, digital_dest)
                data["digital_art_file"] = digital_dest.name
            else:
                data["digital_art_file"] = None
                data.setdefault("warnings", []).append(
                    "Arquivo original da arte digital não encontrado em disco."
                )

        data["tracking"] = clean_tracking(data.get("tracking"), request)
        data["total"] = calc_order_total(sale_type, data, digital_artwork_row,
                                         premium=float(buyer.get("premium_until") or 0) > time.time(),
                                         customer=buyer)
        data["order_number"] = order_number
        data["created_at"] = time.strftime("%Y-%m-%d %H:%M:%S")
        data["status"] = "AGUARDANDO_PAGAMENTO"
        data["payment_status"] = "PENDING"

        (folder / "pedido.json").write_text(
            json.dumps(data, ensure_ascii=False, indent=2),
            encoding="utf-8"
        )

        # No servidor, a pasta do pedido sobe pro Storage antes de o pedido
        # existir no banco: pedido salvo sem as artes não acontece.
        await run_in_threadpool(cloud_put_dir, folder)

        total = float(data.get("total", 0))
        if in_cart:
            with db() as con:
                con.execute(
                    """INSERT INTO cart_items
                       (id,created_at,customer_id,customer_name,customer_email,customer_whatsapp,
                        sale_type,total,folder_path,data_json)
                       VALUES(?,?,?,?,?,?,?,?,?,?)""",
                    (oid, time.time(), buyer["id"], name, customer.get("email", ""), customer.get("whatsapp", ""),
                     sale_type, total, str(folder), json.dumps(data, ensure_ascii=False))
                )
                count = con.execute("SELECT COUNT(*) FROM cart_items WHERE customer_id=?", (buyer["id"],)).fetchone()[0]
            return {"ok": True, "id": oid, "cart": True, "total": total, "count": count}
        try:
            with db() as con:
                con.execute(
                    """INSERT INTO orders
                       (id,order_number,created_at,customer_name,customer_email,
                        customer_whatsapp,sale_type,status,payment_status,total,
                        folder_path,production_drop_path,data_json,customer_id)
                       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (
                        oid, order_number, time.time(), name,
                        customer.get("email", ""), customer.get("whatsapp", ""),
                        sale_type, "AGUARDANDO_PAGAMENTO", "PENDING", total,
                        str(folder), None, json.dumps(data, ensure_ascii=False),
                        buyer["id"]
                    )
                )
        except dbcompat.IntegrityError:
            # Dois pedidos criados no mesmíssimo segundo podem colidir
            # no número (order_number é calculado antes do INSERT, não é
            # atômico). Antes isso derrubava o pedido com um erro cru;
            # agora tenta de novo com um sufixo, sem perder a arte já
            # salva em disco.
            order_number = f"{order_number}-{uuid.uuid4().hex[:4]}"
            data["order_number"] = order_number
            (folder / "pedido.json").write_text(
                json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8"
            )
            await run_in_threadpool(cloud_put, folder / "pedido.json")
            with db() as con:
                con.execute(
                    """INSERT INTO orders
                       (id,order_number,created_at,customer_name,customer_email,
                        customer_whatsapp,sale_type,status,payment_status,total,
                        folder_path,production_drop_path,data_json,customer_id)
                       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (
                        oid, order_number, time.time(), name,
                        customer.get("email", ""), customer.get("whatsapp", ""),
                        sale_type, "AGUARDANDO_PAGAMENTO", "PENDING", total,
                        str(folder), None, json.dumps(data, ensure_ascii=False),
                        buyer["id"]
                    )
                )

        if sale_type in DTF_SHEET_TYPES:
            await run_in_threadpool(write_dtf_report, order_number, name, data.get("sources") or [])

        return {
            "ok": True,
            "id": oid,
            "order_number": order_number,
            "status": "AGUARDANDO_PAGAMENTO",
            "total": total
        }
    except Exception as exc:
        shutil.rmtree(folder, ignore_errors=True)
        await run_in_threadpool(cloud_delete_dir, folder)
        if isinstance(exc, cloud_storage.StorageError):
            print(f"[storage] pedido não criado: {exc}")
            raise HTTPException(502, "Não foi possível guardar as artes do pedido. Tente de novo em instantes.")
        raise


# ---------- Carrinho ----------
# O cliente monta camisetas e chapas de DTF e paga tudo junto. Cada item fica
# guardado na conta (cart_items, com as artes já enviadas). Fechar o carrinho
# vira um pedido só: um número (261114-0002; com mais de um item, 261114-0002-1,
# -2...), um pagamento e a mesma etapa de produção pra todos os itens.
CART_MAX_ITEMS = 20
CART_DAYS = 15  # item parado no carrinho mais que isso é apagado (as artes ocupam espaço)


def cart_rows(buyer_id: str) -> list[dict[str, Any]]:
    with db() as con:
        rows = con.execute("SELECT * FROM cart_items WHERE customer_id=? ORDER BY created_at", (buyer_id,)).fetchall()
    return [dict(r) for r in rows]


def remove_cart_files(item: dict[str, Any]):
    shutil.rmtree(item["folder_path"], ignore_errors=True)
    try:
        cloud_delete_dir(item["folder_path"])
    except cloud_storage.StorageError as exc:
        print(f"[storage] item de carrinho {item['id']} não foi apagado: {exc}")


def drop_stale_cart_items():
    limit = time.time() - CART_DAYS * 86400
    with db() as con:
        old = [dict(r) for r in con.execute("SELECT * FROM cart_items WHERE created_at < ?", (limit,)).fetchall()]
        con.execute("DELETE FROM cart_items WHERE created_at < ?", (limit,))
    for item in old:
        remove_cart_files(item)


def cart_item_view(item: dict[str, Any]) -> dict[str, Any]:
    return order_for_customer({**item, "order_number": "", "status": "CARRINHO", "payment_status": "PENDING"})


@app.get("/api/cart")
def get_cart(buyer: dict[str, Any] = Depends(require_buyer)) -> dict[str, Any]:
    drop_stale_cart_items()
    rows = cart_rows(buyer["id"])
    return {"items": [cart_item_view(r) for r in rows], "total": round(sum(float(r["total"]) for r in rows), 2),
            "keep_days": CART_DAYS}


@app.get("/api/cart/{item_id}/placement/{side}")
def cart_item_placement(item_id: str, side: str, buyer: dict[str, Any] = Depends(require_buyer)):
    """Foto da camiseta com a arte, pra mostrar o item no carrinho."""
    item = next((r for r in cart_rows(buyer["id"]) if r["id"] == item_id), None)
    key = {"FRONT": "placement_front", "BACK": "placement_back"}.get(side)
    info = (json.loads(item["data_json"]).get(key) or {}) if item and key else {}
    path = Path(item["folder_path"]) / str(info.get("file") or "") if item else None
    if not path or not info.get("file") or not cloud_get(path):
        raise HTTPException(404, "Foto não encontrada.")
    return FileResponse(path)


@app.delete("/api/cart/{item_id}")
def remove_cart_item(item_id: str, buyer: dict[str, Any] = Depends(require_buyer)) -> dict[str, Any]:
    item = next((r for r in cart_rows(buyer["id"]) if r["id"] == item_id), None)
    if not item:
        raise HTTPException(404, "Item não encontrado no carrinho.")
    with db() as con:
        con.execute("DELETE FROM cart_items WHERE id=?", (item_id,))
    remove_cart_files(item)
    return {"ok": True, "count": len(cart_rows(buyer["id"]))}


def clean_order_label(value: Any) -> str:
    """Etiqueta do pedido (só Admin): RIPFIRE, IMPURE... Vai no nome dos arquivos
    da produção, então só letras, números, espaço e hífen, até 20 caracteres."""
    import unicodedata
    text = unicodedata.normalize("NFKD", str(value or "")).encode("ascii", "ignore").decode()
    text = re.sub(r"[^A-Za-z0-9 -]", "", text).strip().upper()
    return re.sub(r"\s+", " ", text)[:20].strip()


@app.post("/api/cart/checkout")
def cart_checkout(request: Request, payload: dict[str, Any] | None = None,
                  buyer: dict[str, Any] = Depends(require_buyer),
                  x_admin_token: str | None = Header(None)) -> dict[str, Any]:
    """Fecha o carrinho: os itens viram um pedido só, aguardando pagamento.
    Admin logado ou conta interna pode dar uma etiqueta ao pedido (payload.label)."""
    check_order_rate_limit(buyer)
    label = clean_order_label((payload or {}).get("label"))
    # Etiqueta: Admin logado ou conta interna. Antes, sem permissão, ela sumia
    # calada e o pedido saía sem nome; agora avisa antes de fechar o pedido.
    if label and not buyer.get("internal") and not admin_from_headers(request, x_admin_token):
        raise HTTPException(403, "A etiqueta é só para o Admin ou a conta interna. Entre de novo no Admin (a sessão pode ter expirado) ou apague a etiqueta.")
    items = cart_rows(buyer["id"])
    if not items:
        raise HTTPException(400, "Seu carrinho está vazio.")
    cart_id = uuid.uuid4().hex[:12] if len(items) > 1 else None
    now = time.time()
    placed: list[tuple[dict[str, Any], str, dict[str, Any]]] = []
    for attempt in range(3):
        base = next_order_number()
        placed = []
        try:
            with db() as con:
                for i, item in enumerate(items, start=1):
                    number = f"{base}-{i}" if cart_id else base
                    data = json.loads(item["data_json"])
                    data |= {"order_number": number, "created_at": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(now))}
                    if cart_id:
                        data["cart"] = {"number": base, "item": i, "of": len(items)}
                    if label:
                        data["label"] = label
                    con.execute(
                        """INSERT INTO orders
                           (id,order_number,created_at,customer_name,customer_email,
                            customer_whatsapp,sale_type,status,payment_status,total,
                            folder_path,production_drop_path,data_json,customer_id,cart_id)
                           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                        (item["id"], number, now, item["customer_name"], item["customer_email"],
                         item["customer_whatsapp"], item["sale_type"], "AGUARDANDO_PAGAMENTO", "PENDING",
                         item["total"], item["folder_path"], None, json.dumps(data, ensure_ascii=False),
                         buyer["id"], cart_id)
                    )
                    con.execute("DELETE FROM cart_items WHERE id=?", (item["id"],))
                    placed.append((item, number, data))
            break
        except dbcompat.IntegrityError:
            # Outro pedido pegou o mesmo número no mesmo instante: tenta com o próximo.
            if attempt == 2:
                raise HTTPException(503, "Não foi possível fechar o pedido agora. Tente de novo.")
    for item, number, data in placed:
        # O pedido.json da pasta passa a levar o número; o relatório do DTF só existe com ele.
        try:
            folder = Path(item["folder_path"])
            folder.mkdir(parents=True, exist_ok=True)
            (folder / "pedido.json").write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
            cloud_put(folder / "pedido.json")
        except (OSError, cloud_storage.StorageError) as exc:
            print(f"[carrinho] pedido.json do pedido {number} não foi atualizado: {exc}")
        if item["sale_type"] in DTF_SHEET_TYPES:
            write_dtf_report(number, item["customer_name"], data.get("sources") or [])
    internal = bool(buyer.get("internal"))
    if internal:  # conta interna: aprovado sem cobrança, vai direto pra produção
        for item, _number, _data in placed:
            mark_order_paid(item["id"], "INTERNO", "interno")
    return {"ok": True, "id": placed[0][0]["id"], "ids": [p[0]["id"] for p in placed], "order_number": base,
            "internal": internal, "items": len(placed), "status": "LIBERADO_PRODUCAO" if internal else "AGUARDANDO_PAGAMENTO",
            "total": round(sum(float(p[0]["total"]) for p in placed), 2)}


@app.get("/api/orders")
def list_orders(staff: dict[str, Any] = Depends(require_staff)) -> list[dict[str, Any]]:
    cancel_stale_orders()
    with db() as con:
        rows = con.execute(
            """SELECT id,order_number,created_at,customer_name,customer_email,customer_whatsapp,
                      sale_type,status,payment_status,total,folder_path,production_drop_path,
                      data_json,stage,stage_at,stage_by,payment_ref,payment_method,wa_notified_at,wa_notified_by,
                      cancel_by,cancel_at,cancel_reason,cart_id,paid_at,files_purged_at
               FROM orders ORDER BY created_at DESC, order_number"""
        ).fetchall()

    costs = get_costs()
    result: list[dict[str, Any]] = []
    for row in rows:
        d = dict(row)
        try:
            d["data"] = json.loads(d.pop("data_json"))
        except Exception:
            d["data"] = {}
        try:
            d["cost"] = order_cost(d, d["data"], costs) if d["payment_status"] == "PAID" else None
        except Exception:
            d["cost"] = None
        if not staff_sees_order(staff, d):
            continue
        result.append(d if sees_money(staff) else hide_money(d))
    return result


@app.post("/api/orders/{order_id}/mark-paid", dependencies=[Depends(require_admin)])
def mark_paid(order_id: str) -> dict[str, Any]:
    row = load_order(order_id)
    if not row:
        raise HTTPException(404, "Pedido não encontrado.")

    path = mark_order_paid(order_id)
    for other in order_group(row):  # carrinho: o pagamento vale pra todos os itens
        if other["id"] != order_id and other["payment_status"] == "PENDING" and other["status"] != "CANCELADO":
            mark_order_paid(other["id"])

    return {
        "ok": True,
        "status": "LIBERADO_PRODUCAO",
        "payment_status": "PAID",
        "production_drop_path": path
    }


@app.post("/api/orders/{order_id}/mark-ready")
def mark_ready(order_id: str, staff: dict[str, Any] = Depends(require_staff)) -> dict[str, Any]:
    """Última etapa que o cliente vê em "Minha conta": pedido pronto."""
    row = staff_order(order_id, staff)
    if row["sale_type"] == "PREMIUM_SUB":
        raise HTTPException(400, "Pedido de premium não tem produção.")
    if row["payment_status"] != "PAID":
        raise HTTPException(400, "Pedido ainda não está pago.")
    ids = production_group_ids(row)
    with db() as con:
        con.execute(f"UPDATE orders SET status='PRONTO', stage='FINALIZADO', stage_at=? WHERE id IN ({','.join('?' * len(ids))})",
                    (time.time(), *ids))
    return {"ok": True, "status": "PRONTO"}


def production_group_ids(row: dict[str, Any]) -> list[str]:
    """O pedido e, se veio de um carrinho, os outros itens pagos dele (em produção)."""
    return [row["id"]] + [r["id"] for r in order_group(row) if r["id"] != row["id"]
                          and r["payment_status"] == "PAID" and r["status"] != "CANCELADO"
                          and r["sale_type"] != "PREMIUM_SUB"]


# ---------- Etapas da produção (Admin) ----------
# Pago → Em análise → Em fila → Em impressão → Finalizado → Enviado. Vazio = pago
# e ainda não mexido. Finalizado/Enviado também marcam o pedido como PRONTO,
# que é o que o cliente vê em "Minha conta".
ORDER_STAGES = {
    "PAGO": "Pago", "EM_ANALISE": "Em análise", "EM_FILA": "Em fila",
    "EM_IMPRESSAO": "Em impressão", "FINALIZADO": "Finalizado", "ENVIADO": "Enviado",
}


class StaffLogin(BaseModel):
    user: str
    password: str
    code: str = ""


@app.post("/api/admin/login")
def staff_login(payload: StaffLogin, request: Request) -> dict[str, Any]:
    user = payload.user.strip()
    account = check_staff_password(request, user, payload.password)
    totp = staff_totp_row(account["user"])
    if totp and totp["enabled"]:
        if not payload.code.strip():
            return {"need_code": True}
        fail_keys = [f"admin-ip:{client_ip(request)}", f"admin-user:{user.lower()[:100]}"]
        counter = totp_match(totp["secret"], payload.code, int(totp["last_counter"] or 0))
        if counter is None:
            login_failed(fail_keys, "Código de verificação inválido.")
        with db() as con:
            con.execute("UPDATE staff_totp SET last_counter=? WHERE username=?", (counter, account["user"]))
    login_ok([f"admin-ip:{client_ip(request)}", f"admin-user:{user.lower()[:100]}"])
    return {"token": new_staff_session(account["user"]), "user": account["user"], "role": account["role"],
            "two_factor": bool(totp and totp["enabled"]), "expires_in": STAFF_SESSION_SECONDS}


@app.post("/api/admin/logout")
def staff_logout(staff: dict[str, Any] = Depends(require_staff_login)) -> dict[str, Any]:
    if staff["token"]:
        with db() as con:
            con.execute("DELETE FROM staff_sessions WHERE token_hash=?",
                        (hashlib.sha256(staff["token"].encode()).hexdigest(),))
    return {"ok": True}


@app.get("/api/admin/me")
def staff_me(staff: dict[str, Any] = Depends(require_staff_login)) -> dict[str, Any]:
    return {"user": staff["user"], "role": staff["role"], "role_name": ROLES[staff["role"]],
            "two_factor": staff_has_2fa(staff["user"]), "sees_money": sees_money(staff),
            "two_factor_required": staff["role"] == "admin" and admin_2fa_required(),
            "from_config": staff["user"] in config_staff()}


class TwoFactorCode(BaseModel):
    code: str = ""
    password: str = ""


@app.post("/api/admin/2fa/setup")
def staff_2fa_setup(staff: dict[str, Any] = Depends(require_staff_login)) -> dict[str, Any]:
    """Gera a chave nova (ainda desligada). Liga só depois de confirmar um código."""
    if staff_has_2fa(staff["user"]):
        raise HTTPException(400, "A verificação em duas etapas já está ligada.")
    secret = base64.b32encode(secrets.token_bytes(20)).decode().rstrip("=")
    with db() as con:
        con.execute("DELETE FROM staff_totp WHERE username=?", (staff["user"],))
        con.execute("INSERT INTO staff_totp (username, secret, enabled, last_counter) VALUES(?,?,0,0)",
                    (staff["user"], secret))
    issuer = urllib.parse.quote(str(CONFIG.get("store_name") or "Ripfire Studio"))
    label = urllib.parse.quote(f"{CONFIG.get('store_name') or 'Ripfire'} Admin:{staff['user']}")
    return {"secret": secret, "uri": f"otpauth://totp/{label}?secret={secret}&issuer={issuer}&digits=6&period=30"}


@app.post("/api/admin/2fa/enable")
def staff_2fa_enable(payload: TwoFactorCode, request: Request, staff: dict[str, Any] = Depends(require_staff_login)):
    row = staff_totp_row(staff["user"])
    if not row:
        raise HTTPException(400, "Gere a chave primeiro.")
    fail_keys = [f"2fa:{staff['user']}"]
    login_guard(fail_keys)
    counter = totp_match(row["secret"], payload.code, int(row["last_counter"] or 0))
    if counter is None:
        login_failed(fail_keys, "Código inválido. Confira a hora do celular e tente o código novo.", 400)
    with db() as con:
        con.execute("UPDATE staff_totp SET enabled=1, last_counter=? WHERE username=?", (counter, staff["user"]))
        # Liga o 2FA e derruba as outras sessões desse usuário.
        con.execute("DELETE FROM staff_sessions WHERE username=? AND token_hash!=?",
                    (staff["user"], hashlib.sha256((staff["token"] or "").encode()).hexdigest()))
    return {"ok": True}


@app.post("/api/admin/2fa/disable")
def staff_2fa_disable(payload: TwoFactorCode, request: Request, staff: dict[str, Any] = Depends(require_staff_login)):
    check_staff_password(request, staff["user"], payload.password)
    row = staff_totp_row(staff["user"])
    if row and row["enabled"] and totp_match(row["secret"], payload.code, int(row["last_counter"] or 0)) is None:
        raise HTTPException(400, "Código de verificação inválido.")
    with db() as con:
        con.execute("DELETE FROM staff_totp WHERE username=?", (staff["user"],))
    return {"ok": True}


EMAIL_RE = re.compile(r"[^@\s]+@[^@\s]+\.[^@\s]+")


@app.get("/api/admin/staff", dependencies=[Depends(require_admin_setup)])
def staff_list() -> dict[str, Any]:
    with db() as con:
        rows = [dict(r) for r in con.execute("SELECT username, role, email, created_at, created_by FROM staff_users").fetchall()]
        twofa = {r["username"] for r in con.execute("SELECT username FROM staff_totp WHERE enabled=1").fetchall()}
    active_cfg = config_staff()
    all_cfg = config_staff(include_disabled=True)
    out = [{"user": a["user"], "role": a["role"], "email": "", "source": "config", "created_at": None,
            "created_by": "", "active": a["user"] in active_cfg} for a in all_cfg.values()]
    out += [{"user": r["username"], "role": r["role"], "email": r["email"], "source": "equipe",
             "created_at": r["created_at"], "created_by": r["created_by"], "active": True}
            for r in rows if r["username"] not in all_cfg]
    # Mesmo nome no config.json e no banco: o do config.json é o que entra; o do banco fica parado.
    out += [{"user": r["username"], "role": r["role"], "email": r["email"], "source": "duplicado",
             "created_at": r["created_at"], "created_by": r["created_by"], "active": False}
            for r in rows if r["username"] in all_cfg]
    for item in out:
        item["two_factor"] = item["user"] in twofa
        item["role"] = norm_role(item["role"])
        item["role_name"] = ROLES[item["role"]]
    return {"staff": out, "config_logins": len(all_cfg), "config_logins_disabled": config_logins_disabled(),
            "db_admins": db_admin_count(), "email_ready": bool(mail_provider())}


class StaffCreate(BaseModel):
    user: str
    password: str
    role: str
    email: str = ""


@app.post("/api/admin/staff")
def staff_create(payload: StaffCreate, staff: dict[str, Any] = Depends(require_admin_setup)) -> dict[str, Any]:
    user, email = payload.user.strip(), payload.email.strip().lower()
    if not re.fullmatch(r"[A-Za-z0-9._-]{3,40}", user):
        raise HTTPException(400, "Usuário com 3 a 40 letras, números, ponto, traço ou sublinhado.")
    if payload.role not in ROLES:
        raise HTTPException(400, "Papel inválido.")
    check_staff_password_rules(payload.password, user, email)
    if email and not EMAIL_RE.fullmatch(email):
        raise HTTPException(400, "E-mail inválido.")
    if payload.role == "admin" and not email:
        raise HTTPException(400, "Admin precisa de e-mail (é por ele que a senha é recuperada).")
    if staff_account(user) or user in config_staff(include_disabled=True):
        raise HTTPException(400, "Já existe um usuário com esse nome.")
    with db() as con:
        if email and con.execute("SELECT 1 FROM staff_users WHERE email=?", (email,)).fetchone():
            raise HTTPException(400, "Esse e-mail já é de outro usuário da equipe.")
        con.execute("INSERT INTO staff_users (username, password_hash, role, email, created_at, created_by) VALUES(?,?,?,?,?,?)",
                    (user, hash_password(payload.password), payload.role, email, time.time(), staff["user"]))
    return {"ok": True}


@app.delete("/api/admin/staff/{user}")
def staff_delete(user: str, staff: dict[str, Any] = Depends(require_admin_setup)) -> dict[str, Any]:
    # Tudo que consulta o banco por fora é lido antes de abrir a conexão (uma
    # conexão dentro de outra trava o Postgres com pouco movimento).
    in_config = user in config_staff(include_disabled=True)
    cfg_disabled = config_logins_disabled()
    admins = db_admin_count()
    with db() as con:
        row = con.execute("SELECT role FROM staff_users WHERE username=?", (user,)).fetchone()
        if in_config and not row:
            raise HTTPException(400, "Esse usuário vem do config.json: remova por lá.")
        if user == staff["user"] and not in_config:
            raise HTTPException(400, "Você não pode remover o próprio usuário.")
        if row and row["role"] == "admin" and not in_config and cfg_disabled and admins <= 1:
            raise HTTPException(400, "É o último admin: crie outro antes de remover.")
        con.execute("DELETE FROM staff_users WHERE username=?", (user,))
        if not in_config:  # o 2FA e a sessão do login do config.json (mesmo nome) ficam
            con.execute("DELETE FROM staff_totp WHERE username=?", (user,))
            con.execute("DELETE FROM staff_sessions WHERE username=?", (user,))
    return {"ok": True}


class StaffUpdate(BaseModel):
    role: str | None = None
    email: str | None = None
    password: str | None = None


@app.patch("/api/admin/staff/{user}")
def staff_update(user: str, payload: StaffUpdate, staff: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    """Admin muda o papel, o e-mail ou a senha de alguém criado no Admin."""
    in_config = user in config_staff(include_disabled=True)
    cfg_disabled = config_logins_disabled()
    admins = db_admin_count()
    if in_config:
        raise HTTPException(400, "Esse usuário vem do config.json: a senha dele muda por lá (gerar-hash).")
    with db() as con:
        row = con.execute("SELECT username, role, email FROM staff_users WHERE username=?", (user,)).fetchone()
    if not row:
        raise HTTPException(404, "Usuário não encontrado.")
    cur_role = norm_role(row["role"])
    role = cur_role if payload.role is None else payload.role
    if role not in ROLES:
        raise HTTPException(400, "Papel inválido.")
    if role != cur_role and user == staff["user"]:
        raise HTTPException(400, "Você não pode mudar o próprio papel (peça a outro admin).")
    if cur_role == "admin" and role != "admin" and cfg_disabled and admins <= 1:
        raise HTTPException(400, "É o último admin: crie outro antes de mudar o papel dele.")
    email = (row["email"] or "") if payload.email is None else payload.email.strip().lower()
    if email and not EMAIL_RE.fullmatch(email):
        raise HTTPException(400, "E-mail inválido.")
    if role == "admin" and not email:
        raise HTTPException(400, "Admin precisa de e-mail (é por ele que a senha é recuperada).")
    password = payload.password or ""
    if password:
        check_staff_password_rules(password, user, email)
    with db() as con:
        if email and con.execute("SELECT 1 FROM staff_users WHERE email=? AND username<>?", (email, user)).fetchone():
            raise HTTPException(400, "Esse e-mail já é de outro usuário da equipe.")
        con.execute("UPDATE staff_users SET role=?, email=? WHERE username=?", (role, email, user))
        if password:
            con.execute("UPDATE staff_users SET password_hash=? WHERE username=?", (hash_password(password), user))
        if (password or role != cur_role) and user != staff["user"]:
            # Senha ou papel novo: quem estava logado com esse usuário entra de novo.
            con.execute("DELETE FROM staff_sessions WHERE username=?", (user,))
    return {"ok": True, "user": user, "role": role, "role_name": ROLES[role], "email": email}


class ConfigLogins(BaseModel):
    disabled: bool


@app.put("/api/admin/config-logins")
def staff_config_logins(payload: ConfigLogins, staff: dict[str, Any] = Depends(require_admin_setup)) -> dict[str, Any]:
    """Desliga (ou religa) os logins do config.json. Só um admin criado no
    Admin, com 2FA, pode desligar: assim ninguém se tranca fora."""
    if payload.disabled:
        if staff["user"] in config_staff():
            raise HTTPException(400, "Entre com um admin criado no Admin (não do config.json) para desligar esses logins.")
        if not staff_has_2fa(staff["user"]):
            raise HTTPException(400, "Ligue o 2FA no seu usuário antes de desligar os logins do config.json.")
    set_setting("config_logins_disabled", "1" if payload.disabled else "0")
    if payload.disabled:
        users = list(config_staff(include_disabled=True))
        with db() as con:
            for user in users:
                con.execute("DELETE FROM staff_sessions WHERE username=?", (user,))
    return {"ok": True, "disabled": config_logins_disabled()}


@app.delete("/api/admin/staff/{user}/2fa")
def staff_reset_2fa(user: str, staff: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    """Pra quem perdeu o celular: desliga o 2FA e derruba as sessões dele."""
    with db() as con:
        con.execute("DELETE FROM staff_totp WHERE username=?", (user,))
        con.execute("DELETE FROM staff_sessions WHERE username=?", (user,))
    return {"ok": True}


@app.get("/api/admin/security/ip", dependencies=[Depends(require_admin)])
def security_ip(request: Request) -> dict[str, Any]:
    """Diagnóstico: de onde o servidor acha que a chamada veio."""
    names = ("x-forwarded-for", "cf-connecting-ip", "true-client-ip", "x-real-ip", "x-forwarded-proto")
    return {"client_ip": client_ip(request), "connection": request.client.host if request.client else None,
            "headers": {k: request.headers.get(k) for k in names}, "ip_headers": IP_HEADERS}


@app.patch("/api/admin/orders/{order_id}/stage")
def set_order_stage(order_id: str, payload: dict[str, Any], staff: dict[str, Any] = Depends(require_staff)) -> dict[str, Any]:
    stage = str(payload.get("stage") or "").upper()
    if stage not in ORDER_STAGES:
        raise HTTPException(400, "Etapa inválida.")
    row = staff_order(order_id, staff)
    if row["status"] == "CANCELADO":
        raise HTTPException(400, "Pedido cancelado não muda de etapa. Se foi engano, apague e faça de novo.")
    if row["sale_type"] == "PREMIUM_SUB":
        raise HTTPException(400, "Pedido de premium não tem produção.")
    if row["payment_status"] != "PAID":
        raise HTTPException(400, "Pedido ainda não está pago.")
    # Carrinho é um pedido só: a etapa muda em todos os itens pagos dele.
    ids = production_group_ids(row)
    with db() as con:
        con.execute(
            f"""UPDATE orders SET stage=?, stage_at=?, stage_by=?,
               status=CASE WHEN ? IN ('FINALIZADO','ENVIADO') THEN 'PRONTO'
                           WHEN status='PRONTO' THEN 'LIBERADO_PRODUCAO' ELSE status END
               WHERE id IN ({','.join('?' * len(ids))})""",
            (stage, time.time(), staff["user"], stage, *ids)
        )
    return {"ok": True, "stage": stage, "stage_by": staff["user"]}


@app.patch("/api/admin/orders/{order_id}/label", dependencies=[Depends(require_admin)])
def set_order_label(order_id: str, payload: dict[str, Any]) -> dict[str, Any]:
    """Muda a etiqueta do pedido (vale para todos os itens da mesma compra).
    Arquivo que o PC da impressão já baixou continua com o nome antigo."""
    label = clean_order_label(payload.get("label"))
    with db() as con:
        row = con.execute("SELECT id, cart_id FROM orders WHERE id=?", (order_id,)).fetchone()
        if not row:
            raise HTTPException(404, "Pedido não encontrado.")
        rows = con.execute("SELECT id, data_json FROM orders WHERE cart_id=?", (row["cart_id"],)).fetchall() \
            if row["cart_id"] else con.execute("SELECT id, data_json FROM orders WHERE id=?", (order_id,)).fetchall()
        for r in rows:
            try:
                data = json.loads(r["data_json"] or "{}")
            except Exception:
                data = {}
            if label:
                data["label"] = label
            else:
                data.pop("label", None)
            con.execute("UPDATE orders SET data_json=? WHERE id=?", (json.dumps(data, ensure_ascii=False), r["id"]))
    return {"ok": True, "label": label}


# ---------- Aviso de pedido pelo WhatsApp ----------
# A equipe manda pelo WhatsApp da loja (botão no Admin abre a conversa com o texto
# pronto). O texto fica na tabela settings e o Admin pode mudar.
WA_ORDER_MESSAGE_DEFAULT = (
    "Olá, {nome}! Aqui é da Ripfire Studio. 🔥\n\n"
    "Recebemos o seu pedido #{pedido} e o pagamento já foi confirmado. ✅\n"
    "A partir de agora vamos te mandar por aqui as atualizações da produção.\n\n"
    "Qualquer dúvida, é só responder esta mensagem!"
)


@app.get("/api/admin/whatsapp-message", dependencies=[Depends(require_staff)])
def get_wa_message() -> dict[str, Any]:
    return {"message": get_setting("wa_order_message") or WA_ORDER_MESSAGE_DEFAULT,
            "default": WA_ORDER_MESSAGE_DEFAULT}


@app.put("/api/admin/whatsapp-message", dependencies=[Depends(require_admin)])
def put_wa_message(payload: dict[str, Any]) -> dict[str, Any]:
    message = str(payload.get("message") or "").replace("\r\n", "\n").strip()
    if len(message) > 1500:
        raise HTTPException(400, "Mensagem muito longa (máximo 1500 caracteres).")
    set_setting("wa_order_message", "" if message == WA_ORDER_MESSAGE_DEFAULT else message)
    return {"ok": True, "message": message or WA_ORDER_MESSAGE_DEFAULT}


@app.post("/api/admin/orders/{order_id}/wa-notified")
def mark_wa_notified(order_id: str, staff: dict[str, Any] = Depends(require_staff)) -> dict[str, Any]:
    staff_order(order_id, staff)
    now = time.time()
    with db() as con:
        con.execute("UPDATE orders SET wa_notified_at=?, wa_notified_by=? WHERE id=?", (now, staff["user"], order_id))
    return {"ok": True, "wa_notified_at": now, "wa_notified_by": staff["user"]}


# ---------- Pedido de teste (Admin) ----------
# O Admin (com ou sem conta de cliente aberta) cria o pedido pelo site e aprova
# sem cobrança: segue o caminho todo (pasta da produção, etapas, WhatsApp) com
# payment_ref "TESTE", fora do Painel e sem evento de compra no GA/Meta.
@app.post("/api/admin/orders/{order_id}/test-pay", dependencies=[Depends(require_admin)])
def admin_test_pay(order_id: str) -> dict[str, Any]:
    row = load_order(order_id)
    if not row:
        raise HTTPException(404, "Pedido não encontrado.")
    if row["payment_status"] == "PAID":
        raise HTTPException(400, "Esse pedido já está pago.")
    if row["status"] == "CANCELADO":
        raise HTTPException(400, "Pedido cancelado.")
    path = mark_order_paid(order_id, "TESTE", "teste")
    for other in order_group(row):  # carrinho: aprova todos os itens como teste
        if other["id"] != order_id and other["payment_status"] == "PENDING" and other["status"] != "CANCELADO":
            mark_order_paid(other["id"], "TESTE", "teste")
    return {"ok": True, "order_number": cart_number(row), "production_drop_path": path}


# ---------- Custos (Admin) ----------
# Guardados na tabela settings (vão pro Supabase junto com o resto). Com eles o
# painel calcula o custo e o lucro de cada pedido pago.
DEFAULT_COSTS: dict[str, Any] = {
    "dtf_per_meter": 0.0,      # impressão DTF Têxtil: custo por metro do rolo (filme, tinta, pó)
    "dtf_uv_per_meter": 0.0,   # impressão DTF UV: custo por metro do rolo de 29 cm
    # Taxas do Mercado Pago (recebimento na hora), pelo meio que o cliente usou:
    "fee_pix_pct": 0.99,
    "fee_boleto_fixed": 3.49,  # R$ por boleto
    "fee_card_pct": 4.99,      # cartão de crédito/débito e saldo do Mercado Pago
}


def get_costs() -> dict[str, Any]:
    with db() as con:
        row = con.execute("SELECT value FROM settings WHERE key='costs'").fetchone()
    saved = json.loads(row["value"]) if row else {}
    return {**DEFAULT_COSTS, **{k: float(v) for k, v in saved.items() if k in DEFAULT_COSTS}}


def payment_fee(row: dict[str, Any], costs: dict[str, Any]) -> float:
    """Taxa do Mercado Pago pelo meio de pagamento. Pago por fora (marcado no Admin): sem taxa."""
    total, method = float(row["total"] or 0), row.get("payment_method") or ""
    if method == "pix":
        return total * float(costs["fee_pix_pct"]) / 100
    if method == "boleto":
        return float(costs["fee_boleto_fixed"])
    if method == "cartao":
        return total * float(costs["fee_card_pct"]) / 100
    return 0.0


def order_cost(row: dict[str, Any], data: dict[str, Any], costs: dict[str, Any]) -> float:
    """Custo do pedido: a impressão DTF (metros de rolo) e a taxa do pagamento."""
    sale = row["sale_type"]
    fee = payment_fee(row, costs)
    if sale in ("PREMIUM_SUB", "DIGITAL_ART"):
        return round(fee, 2)
    dpi = float(CONFIG.get("dpi") or 300)
    per_m = float(costs.get("dtf_per_meter") or 0)
    roll_m = float(CONFIG.get("dtf_sheet_width_cm") or 58.5) / 100
    if sale in DTF_SHEET_TYPES:
        if sale == "DTF_UV":
            per_m = float(costs.get("dtf_uv_per_meter") or 0)
        art = data.get("production_art") or {}
        meters = (art.get("height_px") or 0) / dpi * 2.54 / 100  # o rolo gasto é o tamanho real da chapa
        return round(fee + meters * per_m, 2)
    # Camiseta: DTF pela área das artes (área ÷ largura do rolo = metros de rolo).
    qty = int(data.get("dtf_quantity") or 0)
    area_m2 = 0.0
    for key in ("production_art", "production_art_back", "production_art_sleeve_right", "production_art_sleeve_left"):
        art = data.get(key) or {}
        if art.get("width_px") and art.get("height_px"):
            area_m2 += (art["width_px"] / dpi * 0.0254) * (art["height_px"] / dpi * 0.0254)
    dtf = area_m2 / roll_m * per_m if roll_m else 0
    return round(fee + qty * dtf, 2)


@app.get("/api/admin/costs", dependencies=[Depends(require_admin)])
def admin_get_costs() -> dict[str, Any]:
    try:
        calc = json.loads(get_setting("cost_calc") or "null")
    except ValueError:
        calc = None
    return {"costs": get_costs(), "models": shirt_models(), "dtf_price_per_m": dtf_price_per_m(),
            "dtf_uv_price_per_m": dtf_uv_price_per_m(), "premium_dtf_discount": premium_dtf_discount(),
            "cost_calc": calc}


def clean_cost_calc(raw: Any) -> dict[str, Any]:
    """Números da calculadora de custo do metro (PET, tintas, consumo). Só guarda
    o que a tela usa: chaves curtas, números de 0 a 1 milhão ou dia/semana/mes."""
    def value(v: Any) -> Any:
        if v in ("dia", "semana", "mes"):
            return v
        return _money_num(v, "custos")
    out: dict[str, Any] = {}
    for k, v in (raw or {}).items():
        if not re.fullmatch(r"[a-z_]{1,20}", str(k)):
            continue
        if isinstance(v, dict):
            out[k] = {kk: value(vv) for kk, vv in list(v.items())[:30] if re.fullmatch(r"[a-z_]{1,20}", str(kk))}
        else:
            out[k] = value(v)
    return out


def _money_num(v: Any, what: str = "valores") -> float:
    try:
        x = float(str(v).replace(",", "."))
    except (TypeError, ValueError):
        raise HTTPException(400, f"Use só números nos {what}.")
    if not 0 <= x <= 1_000_000:
        raise HTTPException(400, "Valor fora do esperado.")
    return round(x, 2)


@app.put("/api/admin/goal", dependencies=[Depends(require_admin)])
def admin_save_goal(payload: dict[str, Any]) -> dict[str, Any]:
    """Meta de receita do mês, mostrada no Painel. Zero tira a meta."""
    goal = _money_num(payload.get("month", 0), "meta")
    set_setting("monthly_goal", str(goal))
    return {"ok": True, "month": goal}


@app.put("/api/admin/costs", dependencies=[Depends(require_admin)])
def admin_save_costs(payload: dict[str, Any]) -> dict[str, Any]:
    costs = {k: _money_num(payload.get(k, DEFAULT_COSTS[k]), "custos") for k in DEFAULT_COSTS}
    if costs["fee_pix_pct"] > 100 or costs["fee_card_pct"] > 100:
        raise HTTPException(400, "A taxa vai de 0 a 100%.")
    set_setting("costs", json.dumps(costs))
    if isinstance(payload.get("cost_calc"), dict):
        set_setting("cost_calc", json.dumps(clean_cost_calc(payload["cost_calc"])))
    if payload.get("dtf_price_per_m") not in (None, ""):
        price = _money_num(payload["dtf_price_per_m"], "preços")
        if price <= 0:
            raise HTTPException(400, "O preço do metro do DTF precisa ser maior que zero.")
        set_setting("dtf_price_per_m", str(price))
    if payload.get("dtf_uv_price_per_m") not in (None, ""):
        price = _money_num(payload["dtf_uv_price_per_m"], "preços")
        if price <= 0:
            raise HTTPException(400, "O preço do metro do DTF UV precisa ser maior que zero.")
        set_setting("dtf_uv_price_per_m", str(price))
    # Preço de venda das camisetas prontas (vem junto, na mesma aba).
    sent = payload.get("shirt_prices")
    if isinstance(sent, dict):
        clean: dict[str, Any] = {}
        for m in shirt_models():
            got = sent.get(m["id"]) or {}
            if m.get("fabrics"):
                fab = {f.get("id"): f for f in got.get("fabrics") or [] if isinstance(f, dict)}
                clean[m["id"]] = {"fabrics": [{"id": f["id"], "price": _money_num(fab.get(f["id"], {}).get("price", f["price"]), "preços")}
                                              for f in m["fabrics"]]}
            else:
                clean[m["id"]] = {"price": _money_num(got.get("price", m.get("price") or 0), "preços")}
        set_setting("shirt_prices", json.dumps(clean))
    return {"ok": True, "costs": get_costs(), "models": shirt_models(), "dtf_price_per_m": dtf_price_per_m(),
            "dtf_uv_price_per_m": dtf_uv_price_per_m()}


# ---------- Clientes (Admin) ----------
@app.get("/api/admin/customers", dependencies=[Depends(require_admin)])
def admin_customers() -> list[dict[str, Any]]:
    with db() as con:
        rows = con.execute(
            """SELECT c.id, c.created_at, c.email, c.full_name, c.phone, c.premium_until, c.internal,
                      c.cep, c.address_number, c.document, c.vip, c.vip_dtf_price, c.vip_uv_price, c.username,
                      CASE WHEN c.google_sub IS NULL THEN 0 ELSE 1 END AS google,
                      (SELECT COUNT(*) FROM orders o WHERE o.customer_id=c.id) AS orders,
                      (SELECT COALESCE(SUM(o.total),0) FROM orders o
                        WHERE o.customer_id=c.id AND o.payment_status='PAID') AS spent
               FROM customers c ORDER BY c.created_at DESC"""
        ).fetchall()
    return [dict(r) for r in rows]


@app.get("/api/admin/customers/{customer_id}/report", dependencies=[Depends(require_admin)])
def admin_customer_report(customer_id: str) -> dict[str, Any]:
    """Painel de um cliente: cada pedido com metros de DTF, camisas por modelo,
    cor e tamanho, artes usadas e valor. O navegador filtra o período e agrupa."""
    with db() as con:
        cust = con.execute(
            "SELECT id, created_at, email, full_name, phone, premium_until, internal FROM customers WHERE id=?",
            (customer_id,)).fetchone()
        if not cust:
            raise HTTPException(404, "Cliente não encontrado.")
        cust = dict(cust)
        rows = [dict(r) for r in customer_orders(con, cust)]
        lib = {r["id"]: r["name"] for r in con.execute("SELECT id, name FROM library_arts")}
        cat = {r["id"]: r["name"] for r in con.execute("SELECT id, name FROM artworks")}
        cart = con.execute("SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS v FROM cart_items WHERE customer_id=?",
                           (customer_id,)).fetchone()

    def art_labels(data: dict[str, Any]) -> list[str]:
        out: list[str] = []
        for key in ("sources", "sources_front", "sources_back", "sources_sleeve_right", "sources_sleeve_left"):
            for src in data.get(key) or []:
                if src.get("premium_id"):
                    out.append(lib.get(src["premium_id"]) or "Arte da biblioteca (removida)")
                elif src.get("artwork_id"):
                    out.append(cat.get(src["artwork_id"]) or "Arte do catálogo")
                elif src.get("type") == "text" or src.get("origin") == "TEXT":
                    out.append(f'Texto "{(src.get("text") or "").strip()[:40]}"')
                else:
                    out.append(f'Arte enviada: {src["name"]}' if src.get("name") else "Arte enviada pelo cliente")
        return out

    orders = []
    for r in rows:
        try:
            data = json.loads(r.get("data_json") or "{}")
        except ValueError:
            data = {}
        product = data.get("product") or {}
        design = data.get("design") or {}
        shirts = [{"model": product.get("shirt_model") or "", "color": product.get("color") or "", "size": size, "qty": int(qty)}
                  for size, qty in (product.get("sizes") or {}).items() if str(qty).isdigit() and int(qty) > 0]
        orders.append({
            "id": r["id"], "order_number": r["order_number"], "created_at": r["created_at"],
            "paid_at": float(r.get("paid_at") or 0),
            "sale_type": r["sale_type"], "status": r["status"], "payment_status": r["payment_status"],
            "test": r.get("payment_ref") == "TESTE", "internal": r.get("payment_ref") == "INTERNO", "stage": r.get("stage") or "", "total": float(r["total"] or 0),
            "meters": round(float(design.get("height_cm") or 0) / 100, 2) if r["sale_type"] in DTF_SHEET_TYPES else 0,
            "shirts": shirts, "arts": art_labels(data),
        })
    return {"customer": cust, "orders": orders, "cart": {"items": cart["n"], "total": float(cart["v"])}}


class AdminCustomerUpdate(BaseModel):
    full_name: str
    email: str
    phone: str = ""
    cep: str = ""
    address_number: str = ""
    document: str = ""
    internal: bool | None = None  # conta interna (pedidos sem cobrança); None = não mexe
    vip: bool | None = None       # cliente VIP (preço próprio do metro); None = não mexe
    vip_dtf_price: float | None = None  # R$/m no DTF Têxtil (0 = preço normal)
    vip_uv_price: float | None = None   # R$/m no DTF UV (0 = preço normal)


@app.patch("/api/admin/customers/{customer_id}", dependencies=[Depends(require_admin)])
def admin_update_customer(customer_id: str, payload: AdminCustomerUpdate) -> dict[str, Any]:
    profile = clean_profile(payload.full_name, payload.phone, payload.cep, payload.address_number, payload.document)
    email = payload.email.strip().lower()
    if not EMAIL_RE.fullmatch(email):
        raise HTTPException(400, "E-mail inválido.")
    with db() as con:
        if not con.execute("SELECT 1 FROM customers WHERE id=?", (customer_id,)).fetchone():
            raise HTTPException(404, "Cliente não encontrado.")
        if con.execute("SELECT 1 FROM customers WHERE lower(email)=? AND id<>?", (email, customer_id)).fetchone():
            raise HTTPException(400, "Esse e-mail já é de outra conta.")
        con.execute(
            "UPDATE customers SET full_name=?, email=?, phone=?, cep=?, address_number=?, document=? WHERE id=?",
            (profile["full_name"], email, profile["phone"], profile["cep"], profile["address_number"],
             profile["document"], customer_id))
        if payload.internal is not None:
            con.execute("UPDATE customers SET internal=? WHERE id=?", (1 if payload.internal else 0, customer_id))
            # Conta interna tem Premium sem prazo; desmarcou, esse Premium sai.
            if payload.internal:
                con.execute("UPDATE customers SET premium_until=? WHERE id=? AND premium_until < ?",
                            (INTERNAL_PREMIUM_UNTIL, customer_id, INTERNAL_PREMIUM_UNTIL))
            else:
                con.execute("UPDATE customers SET premium_until=0 WHERE id=? AND premium_until >= ?",
                            (customer_id, INTERNAL_PREMIUM_UNTIL))
        if payload.vip is not None:
            prices = []
            for v in (payload.vip_dtf_price, payload.vip_uv_price):
                v = float(v or 0)
                if not 0 <= v <= 10000:
                    raise HTTPException(400, "Preço do metro fora do esperado.")
                prices.append(round(v, 2))
            if payload.vip and not any(prices):
                raise HTTPException(400, "Informe o preço do metro do VIP (Têxtil, UV ou os dois).")
            con.execute("UPDATE customers SET vip=?, vip_dtf_price=?, vip_uv_price=? WHERE id=?",
                        (1 if payload.vip else 0, prices[0] if payload.vip else 0, prices[1] if payload.vip else 0,
                         customer_id))
    return {"ok": True}


@app.delete("/api/admin/customers/{customer_id}", dependencies=[Depends(require_admin)])
def admin_delete_customer(customer_id: str) -> dict[str, Any]:
    with db() as con:
        row = con.execute("SELECT * FROM customers WHERE id=?", (customer_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Cliente não encontrado.")
    return {"ok": True, "deleted_unpaid_orders": delete_customer_account(dict(row), "loja")}


# ---------- Painel (Admin) ----------
@app.get("/api/admin/dashboard", dependencies=[Depends(require_admin)])
def admin_dashboard(days: int = 30) -> dict[str, Any]:
    """Tudo que o painel do Admin mostra, por dia: visitas, contas novas,
    premium, pedidos, receita, custo. O navegador agrupa em semana/mês."""
    days = max(1, min(days, 730))
    since_ts = time.time() - days * 86400
    since_day = time.strftime("%Y-%m-%d", time.localtime(since_ts))
    day_expr = local_day_sql("created_at")
    costs = get_costs()
    with db() as con:
        hits = [dict(r) for r in con.execute(
            "SELECT day, page, hits FROM page_hits WHERE day >= ?", (since_day,))]
        signups = [dict(r) for r in con.execute(
            f"SELECT {day_expr} AS day, COUNT(*) AS n FROM customers WHERE created_at >= ? GROUP BY 1",
            (since_ts,))]
        deletions = [dict(r) for r in con.execute(
            f"SELECT {day_expr} AS day, COUNT(*) AS n FROM account_deletions WHERE created_at >= ? GROUP BY 1",
            (since_ts,))]
        # Carrinhos com itens agora (fora a conta de teste do Admin): quem, quantos itens, valor e desde quando.
        carts = [dict(r) for r in con.execute(
            """SELECT customer_id, MAX(customer_name) AS name, MAX(customer_email) AS email,
                      MAX(customer_whatsapp) AS whatsapp, COUNT(*) AS items, SUM(total) AS total,
                      MIN(created_at) AS since, MAX(created_at) AS last
               FROM cart_items WHERE customer_id NOT LIKE 'admin-%' GROUP BY customer_id ORDER BY MAX(created_at) DESC""")]
        orders = [dict(r) for r in con.execute(
            f"""SELECT {day_expr} AS day, created_at, sale_type, payment_status, status, stage, total, data_json, payment_method
                FROM orders WHERE created_at >= ? AND COALESCE(payment_ref,'') NOT IN ('TESTE','INTERNO')""", (since_ts,))]
        # Meta do mês: o que entrou (pago) desde o dia 1, no fuso da loja, fora os testes.
        month_start = time.mktime(time.localtime()[:2] + (1, 0, 0, 0, 0, 0, -1))
        month_revenue = con.execute(
            """SELECT COALESCE(SUM(total),0) AS v FROM orders WHERE created_at >= ? AND payment_status='PAID'
               AND COALESCE(payment_ref,'') NOT IN ('TESTE','INTERNO')""", (month_start,)).fetchone()["v"]
        totals = con.execute(
            """SELECT (SELECT COUNT(*) FROM customers) AS customers,
                      (SELECT COUNT(*) FROM customers WHERE premium_until > ? AND COALESCE(internal,0)=0) AS premium_active,
                      (SELECT COUNT(*) FROM orders WHERE payment_status='PAID' AND sale_type!='PREMIUM_SUB'
                         AND COALESCE(stage,'') NOT IN ('FINALIZADO','ENVIADO')) AS in_production""",
            (time.time(),)
        ).fetchone()
    out_orders = []
    for o in orders:
        try:
            data = json.loads(o.pop("data_json") or "{}")
        except Exception:
            data = {}
        o["cost"] = order_cost(o, data, costs) if o["payment_status"] == "PAID" else 0
        out_orders.append(o)
    return {"days": days, "since": since_day, "hits": hits, "signups": signups, "deletions": deletions,
            "carts": carts, "orders": out_orders,
            "goal": {"month": float(get_setting("monthly_goal") or 0), "revenue": round(float(month_revenue or 0), 2)},
            "totals": dict(totals), "costs_set": bool(costs.get("dtf_per_meter"))}


@app.get("/api/admin/orders/{order_id}/files")
def download_order_files(order_id: str, staff: dict[str, Any] = Depends(require_staff)):
    """Arquivos do pedido num zip, baixados pelo Admin. Com o site num
    servidor, orders/, PRODUCAO_PAGA/ e SomenteDTFs/ ficam lá, não no PC
    do RIP: é por aqui que as artes chegam na produção."""
    row = staff_order(order_id, staff)
    if row["sale_type"] == "PREMIUM_SUB":
        raise HTTPException(400, "Pedido de premium não tem arquivos.")
    base = f"{row['order_number']}__{safe_name(row['customer_name'])}"
    files: list[Path] = []
    # A pasta de produção (quando pago) repete os arquivos e soma o LEIA-ME.
    for folder in (row["folder_path"], row["production_drop_path"]):
        cloud_get_dir(folder)  # no servidor, traz do Storage o que não está no disco
        if folder and Path(folder).is_dir():
            files += [p for p in Path(folder).iterdir() if p.is_file() and not p.name.endswith(".baixando")]
    report = SOMENTE_DTF_DIR / base / "RELATORIO_ARTES.txt"
    if cloud_get(report):
        files.append(report)
    if not sees_money(staff):  # pedido.json e LEIA-ME levam o valor
        files = [p for p in files if p.name not in MONEY_FILES]
    if row.get("files_purged_at") and not any(p.name.startswith(PURGE_PREFIXES) for p in files):
        raise HTTPException(410, "As artes deste pedido foram apagadas do servidor 24 h depois do pedido. "
                                 "Estão na pasta PEDIDOS do Google Drive.")
    if not files:
        raise HTTPException(404, "Os arquivos deste pedido não estão mais no servidor.")
    tmp = tempfile.NamedTemporaryFile(suffix=".zip", delete=False)
    tmp.close()
    names: set[str] = set()
    with zipfile.ZipFile(tmp.name, "w", zipfile.ZIP_STORED) as z:  # PNG/JPG já vêm comprimidos
        for p in files:
            if p.name not in names:
                names.add(p.name)
                z.write(p, p.name)
    return FileResponse(
        tmp.name, media_type="application/zip", filename=f"{base}.zip",
        background=BackgroundTask(os.unlink, tmp.name)  # apaga o zip depois de enviar
    )


@app.get("/api/admin/orders/{order_id}/file-links")
def order_file_links(order_id: str, staff: dict[str, Any] = Depends(require_staff)) -> dict[str, Any]:
    """Links assinados (valem 1 hora) pra cada arquivo de produção do pedido,
    direto do Supabase Storage. É o que o sync_producao.py usa no PC da
    produção: baixa 500 MB sem passar pelo servidor do site."""
    if not STORE:
        raise HTTPException(400, "Sem Supabase Storage: use /api/admin/orders/{id}/files.")
    row = staff_order(order_id, staff)
    if row["sale_type"] == "PREMIUM_SUB":
        raise HTTPException(400, "Pedido de premium não tem arquivos.")
    report = SOMENTE_DTF_DIR / f"{row['order_number']}__{safe_name(row['customer_name'])}" / "RELATORIO_ARTES.txt"
    try:
        found = [f for f in STORE.list_files(Path(row["folder_path"])) if is_production_file(f["name"])]
        if row["production_drop_path"]:
            found += STORE.list_files(Path(row["production_drop_path"]))
        found += [f for f in STORE.list_files(report.parent) if f["name"] == report.name]
        if not sees_money(staff):
            found = [f for f in found if f["name"] not in MONEY_FILES]
        links = [{"name": f["name"], "size": f["size"], "url": STORE.signed_download_url(f["key"])} for f in found]
    except cloud_storage.StorageError as exc:
        print(f"[storage] {exc}")
        raise HTTPException(502, "Não foi possível falar com o Supabase Storage.")
    if not links:
        raise HTTPException(404, "Os arquivos deste pedido não estão no Storage.")
    return {"folder_name": production_folder_name(row), "files": links}


@app.post("/api/payments/webhook")
def payment_webhook(
    payload: dict[str, Any],
    x_webhook_secret: str | None = Header(None)
) -> dict[str, Any]:
    expected = str(CONFIG.get("payment", {}).get("webhook_secret", ""))
    if not expected or expected == "TROQUE-ESTA-CHAVE":
        raise HTTPException(
            500,
            "payment.webhook_secret ainda não foi trocado em config.json. Configure antes de aceitar pagamentos."
        )
    if not x_webhook_secret or not secrets.compare_digest(x_webhook_secret, expected):
        raise HTTPException(401, "Webhook não autorizado.")

    order_id = str(payload.get("order_id", "")).strip()
    payment_status = str(payload.get("payment_status", "")).strip().upper()

    if payment_status != "PAID":
        return {"ok": True, "ignored": True}

    row = load_order(order_id)
    if not row:
        raise HTTPException(404, "Pedido não encontrado.")

    path = mark_order_paid(order_id)
    return {"ok": True, "production_drop_path": path}


@app.post("/api/me/orders/{order_id}/checkout")
def checkout_order(order_id: str, customer: dict[str, Any] = Depends(require_customer)) -> dict[str, Any]:
    """Link de pagamento do Mercado Pago pro pedido do cliente. Vale também
    pra quem desistiu e volta depois pelo "Pagar agora" em Minha conta."""
    if not mp_token():
        raise HTTPException(503, "O pagamento online ainda não está configurado. Fale com a loja.")
    cancel_stale_orders()
    row = load_order(order_id)
    if not row or not order_is_customers(row, customer):
        raise HTTPException(404, "Pedido não encontrado.")
    if row["payment_status"] == "PAID":
        raise HTTPException(400, "Este pedido já está pago.")
    if row["status"] == "CANCELADO":
        raise HTTPException(400, "Este pedido foi cancelado por falta de pagamento em 24 horas. Faça um pedido novo.")
    # Carrinho: um pagamento só, com todos os itens que ainda faltam pagar.
    to_pay = [r for r in order_group(row) if r["payment_status"] == "PENDING" and r["status"] != "CANCELADO"]
    # O link vence junto com o pedido: ninguém paga um pedido já cancelado.
    expires_at = time.strftime("%Y-%m-%dT%H:%M:%S.000-00:00",
                               time.gmtime(float(row["created_at"]) + unpaid_limit_seconds()))
    preference: dict[str, Any] = {
        "items": [{
            "id": r["order_number"],
            "title": f"{CONFIG.get('store_name') or 'Ripfire Studio'} - pedido {r['order_number']}",
            "quantity": 1,
            "unit_price": round(float(r["total"]), 2),
            "currency_id": "BRL",
        } for r in to_pay],
        "external_reference": payment_reference(row),  # é por ele que o pagamento acha o pedido
        "expires": True,
        "expiration_date_to": expires_at,
    }
    base = site_url()
    if base:
        back = f"{base}/?mp=retorno"
        preference |= {
            "back_urls": {"success": back, "pending": back, "failure": back},
            "auto_return": "approved",
            "notification_url": f"{base}/api/payments/mercadopago",
        }
    res = mp_request("POST", "/checkout/preferences", preference)
    # Credencial de teste (TEST-...) paga no ambiente de testes do Mercado Pago.
    url = (res.get("sandbox_init_point") if mp_token().startswith("TEST-") else None) or res.get("init_point")
    if not url:
        raise HTTPException(502, "O Mercado Pago não devolveu o link de pagamento.")
    return {"url": url}


@app.post("/api/me/orders/{order_id}/sync-payment")
def sync_order_payment(order_id: str, customer: dict[str, Any] = Depends(require_customer)) -> dict[str, Any]:
    """Confere no Mercado Pago se o pedido foi pago: na volta do pagamento e
    no "Já paguei, verificar" (no PC o Mercado Pago não consegue avisar o site)."""
    check_rate_limit(f"sync:{customer['id']}", 20, 60, "Aguarde um pouco antes de verificar de novo.")
    row = load_order(order_id)
    if not row or not order_is_customers(row, customer):
        raise HTTPException(404, "Pedido não encontrado.")
    if row["payment_status"] != "PAID" and mp_token():
        query = urllib.parse.urlencode({"external_reference": payment_reference(row), "sort": "date_created", "criteria": "desc"})
        for payment in mp_request("GET", f"/v1/payments/search?{query}").get("results") or []:
            if apply_mp_payment(payment):
                break
        row = load_order(order_id) or row
    # Total e número vão junto: o site registra a compra no GA/Pixel (se o cliente permitiu).
    # No carrinho, o número e o valor são os da compra inteira.
    group = order_group(row)
    return {"payment_status": row["payment_status"], "status": row["status"],
            "order_number": cart_number(row), "total": round(sum(float(r["total"]) for r in group), 2)}


@app.post("/api/payments/mercadopago")
def mercadopago_webhook(request: Request, payload: dict[str, Any] | None = None) -> dict[str, Any]:
    """Aviso de pagamento do Mercado Pago (notification_url da preferência).
    A rota é pública, então do aviso só sai o id: o pagamento é buscado na
    API com o token da loja antes de liberar qualquer coisa. Responde 200 pra
    tudo que não interessa; erro só quando vale o Mercado Pago tentar de novo."""
    q, body = request.query_params, payload or {}
    data = body.get("data")
    data_id = data.get("id") if isinstance(data, dict) else None
    kind = q.get("type") or q.get("topic") or body.get("type") or body.get("topic")
    payment_id = str(q.get("data.id") or q.get("id") or data_id or "")
    if kind != "payment" or not payment_id.isdigit() or not mp_token():
        return {"ok": True, "ignored": True}
    # missing_ok: o "simular notificação" do painel manda um id que não existe.
    payment = mp_request("GET", f"/v1/payments/{payment_id}", missing_ok=True)
    return {"ok": True, "paid": apply_mp_payment(payment)}


# ---------- Cancelar pedido ----------
# Cliente: só pedido ainda não pago (o pago já pode estar na produção: ele fala
# com a loja). Admin: qualquer um; se foi pago pelo Mercado Pago, pode devolver
# o dinheiro na hora (estorno total). Premium pago cancelado tira os dias.
def cancel_order(row: dict[str, Any], by: str, reason: str = "", refund: bool = False) -> dict[str, Any]:
    if row["status"] == "CANCELADO":
        raise HTTPException(400, "Este pedido já está cancelado.")
    refunded = False
    if refund:
        if row["payment_status"] != "PAID":
            raise HTTPException(400, "Pedido não pago: não há o que devolver.")
        ref = str(row.get("payment_ref") or "")
        if not (ref.isdigit() and mp_token()):
            raise HTTPException(400, "Este pagamento não foi pelo Mercado Pago do site: devolva por fora e cancele sem estorno.")
        # Item de carrinho: o pagamento cobre vários itens, então devolve só o valor deste.
        part = {"amount": round(float(row["total"]), 2)} if len(order_group(row)) > 1 else {}
        mp_request("POST", f"/v1/payments/{ref}/refunds", part, idempotency_key=f"estorno-{row['id']}")
        refunded = True
    with db() as con:
        con.execute(
            """UPDATE orders SET status='CANCELADO', cancel_by=?, cancel_at=?, cancel_reason=?,
               payment_status=CASE WHEN ?=1 THEN 'REFUNDED' ELSE payment_status END WHERE id=?""",
            (by, time.time(), reason[:300], 1 if refunded else 0, row["id"]))
        if row["sale_type"] == "PREMIUM_SUB" and row["status"] == "PREMIUM_LIBERADO":
            data = json.loads(row["data_json"] or "{}")
            cust = con.execute("SELECT premium_until FROM customers WHERE id=?", (data.get("customer_id"),)).fetchone()
            if cust:
                until = max(time.time(), float(cust["premium_until"] or 0) - int(data.get("premium_days") or 30) * 86400)
                con.execute("UPDATE customers SET premium_until=? WHERE id=?",
                            (until if until > time.time() else 0, data["customer_id"]))
    return {"ok": True, "status": "CANCELADO", "refunded": refunded}


@app.post("/api/me/orders/{order_id}/cancel")
def customer_cancel_order(order_id: str, customer: dict[str, Any] = Depends(require_customer)) -> dict[str, Any]:
    row = load_order(order_id)
    if not row or not order_is_customers(row, customer):
        raise HTTPException(404, "Pedido não encontrado.")
    if row["payment_status"] == "PAID":
        raise HTTPException(400, "Pedido já pago não é cancelado por aqui: fale com a loja no WhatsApp.")
    result = cancel_order(row, "cliente", "Cancelado pelo cliente")
    # Carrinho: o pagamento é um só, então os outros itens ainda não pagos saem junto.
    for other in order_group(row):
        if other["id"] != row["id"] and other["status"] != "CANCELADO" and other["payment_status"] == "PENDING":
            cancel_order(other, "cliente", "Cancelado pelo cliente")
    return result


class AdminCancel(BaseModel):
    reason: str = ""
    refund: bool = False


@app.post("/api/admin/orders/{order_id}/cancel")
def admin_cancel_order(order_id: str, payload: AdminCancel, staff: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    row = load_order(order_id)
    if not row:
        raise HTTPException(404, "Pedido não encontrado.")
    return cancel_order(row, staff["user"], payload.reason.strip(), payload.refund)


# ---------- E-mail e recuperação de senha ----------
# O Render grátis bloqueia SMTP: o e-mail sai pela API HTTP do Resend
# (RESEND_API_KEY) ou do Brevo (BREVO_API_KEY). MAIL_FROM é o remetente,
# ex.: "Ripfire Studio <nao-responda@ripfire.com.br>".
RESET_SECONDS = 30 * 60


def mail_provider() -> str:
    if os.getenv("RESEND_API_KEY", "").strip():
        return "resend"
    if os.getenv("BREVO_API_KEY", "").strip():
        return "brevo"
    return ""


def mail_from() -> tuple[str, str]:
    raw = os.getenv("MAIL_FROM", "").strip() or f"{CONFIG.get('store_name') or 'Ripfire Studio'} <nao-responda@ripfire.com.br>"
    m = re.fullmatch(r"\s*(.*?)\s*<([^>]+)>\s*", raw)
    return (m.group(1), m.group(2)) if m else ("", raw)


def send_email(to: str, subject: str, text: str, html: str):
    """Manda o e-mail (numa thread: a resposta da rota não espera, e o tempo
    não entrega se a conta existe). Falha só vai pro log."""
    provider = mail_provider()
    name, address = mail_from()

    def run():
        try:
            if provider == "resend":
                req = urllib.request.Request(
                    "https://api.resend.com/emails", method="POST",
                    data=json.dumps({"from": f"{name} <{address}>" if name else address, "to": [to],
                                     "subject": subject, "text": text, "html": html}).encode(),
                    headers={"Authorization": f"Bearer {os.getenv('RESEND_API_KEY', '').strip()}",
                             "Content-Type": "application/json", "User-Agent": "ripfire-studio"})
            else:
                req = urllib.request.Request(
                    "https://api.brevo.com/v3/smtp/email", method="POST",
                    data=json.dumps({"sender": {"name": name or address, "email": address}, "to": [{"email": to}],
                                     "subject": subject, "textContent": text, "htmlContent": html}).encode(),
                    headers={"api-key": os.getenv("BREVO_API_KEY", "").strip(), "Content-Type": "application/json",
                             "Accept": "application/json"})
            with urllib.request.urlopen(req, timeout=20) as r:
                r.read()
        except Exception as exc:  # noqa: BLE001
            detail = exc.read()[:300] if isinstance(exc, urllib.error.HTTPError) else exc
            print(f"[email] falhou ({provider}) para {to[:3]}***: {detail}")

    if provider:
        threading.Thread(target=run, daemon=True).start()


# ---------- Lembrete de carrinho ----------
# Cliente com itens parados no carrinho há mais de CART_REMIND_HOURS recebe um
# e-mail (um só por carrinho: só sai de novo se ele adicionar outro item).
# Conta interna e Admin não recebem. O link do e-mail desliga os lembretes.
CART_REMIND_HOURS = 24
SALE_LABELS = {"FINISHED_SHIRT": "Camisa Personalizada", "DTF_PLUS_SHIRT": "DTF + camisa", "DTF_ONLY": "DTF Têxtil",
               "DTF_UV": "DTF UV",
               "PREMIUM_SUB": "Premium", "DIGITAL_ART": "Arte digital"}


_MAIL_SECRET: bytes | None = None


def mail_secret() -> bytes:
    """Chave das assinaturas (link de descadastro, link da foto). Fica no banco."""
    global _MAIL_SECRET
    if _MAIL_SECRET is None:
        secret = get_setting("mail_secret")
        if not secret:
            secret = secrets.token_hex(32)
            set_setting("mail_secret", secret)
        _MAIL_SECRET = secret.encode()
    return _MAIL_SECRET


def cart_mail_token(customer_id: str) -> str:
    return hmac.new(mail_secret(), f"cart-off:{customer_id}".encode(), "sha256").hexdigest()[:32]


def brl(v: float) -> str:
    return f"R$ {float(v or 0):,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")


def cart_reminder_email(customer: dict[str, Any], items: list[dict[str, Any]]) -> tuple[str, str, str]:
    store = str(CONFIG.get("store_name") or "Ripfire Studio")
    base = site_url() or "https://ripfirestudio.onrender.com"
    cart_link = base + "/#carrinho"
    off_link = f"{base}/api/cart/reminders/off?c={urllib.parse.quote(customer['id'])}&t={cart_mail_token(customer['id'])}"
    first = (customer.get("full_name") or "").split(" ")[0].replace("<", "")
    total = sum(float(i["total"] or 0) for i in items)
    until = time.strftime("%d/%m", time.localtime(min(float(i["created_at"]) for i in items) + CART_DAYS * 86400))
    n = len(items)
    subject = f"Seu carrinho na {store} está esperando"
    lines = [f"- {SALE_LABELS.get(i['sale_type'], i['sale_type'])}: {brl(i['total'])}" for i in items]
    text = (f"Olá{', ' + first if first else ''}!\n\nVocê deixou {n} {'item' if n == 1 else 'itens'} no carrinho:\n"
            + "\n".join(lines) + f"\nTotal: {brl(total)}\n\nAs artes ficam guardadas até {until}. Para finalizar:\n{cart_link}\n\n"
            f"Não quer mais receber este lembrete? {off_link}\n")
    rows = "".join(f"<tr><td style='padding:6px 0'>{SALE_LABELS.get(i['sale_type'], i['sale_type'])}</td>"
                   f"<td style='padding:6px 0;text-align:right'><b>{brl(i['total'])}</b></td></tr>" for i in items)
    html = (f"<div style='font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#222'>"
            f"<h2 style='margin:0 0 12px'>{store}</h2><p>Olá{', ' + first if first else ''}!</p>"
            f"<p>Você deixou {n} {'item' if n == 1 else 'itens'} no carrinho:</p>"
            f"<table style='width:100%;border-collapse:collapse;border-top:1px solid #eee'>{rows}"
            f"<tr><td style='padding:8px 0;border-top:1px solid #eee'>Total</td><td style='padding:8px 0;border-top:1px solid #eee;text-align:right'><b>{brl(total)}</b></td></tr></table>"
            f"<p>As artes ficam guardadas até <b>{until}</b>.</p>"
            f"<p><a href=\"{cart_link}\" style='display:inline-block;background:#9b59b6;color:#fff;padding:12px 20px;"
            f"border-radius:8px;text-decoration:none;font-weight:bold'>Finalizar meu pedido</a></p>"
            f"<p style='font-size:12px;color:#888'>Não quer mais receber este lembrete? "
            f"<a href=\"{off_link}\" style='color:#888'>Clique aqui</a>.</p></div>")
    return subject, text, html


def cart_reminder_pass() -> int:
    """Manda os lembretes pendentes. Devolve quantos saíram."""
    if not mail_provider():
        return 0
    now = time.time()
    with db() as con:
        groups = con.execute(
            """SELECT c.id, c.email, c.full_name, c.cart_reminded_at, MAX(i.created_at) AS newest
               FROM cart_items i JOIN customers c ON c.id = i.customer_id
               WHERE c.internal = 0 AND c.cart_mail_off = 0 AND c.email != ''
               GROUP BY c.id, c.email, c.full_name, c.cart_reminded_at"""
        ).fetchall()
    sent = 0
    for g in groups:
        g = dict(g)
        if g["newest"] > now - CART_REMIND_HOURS * 3600 or g["cart_reminded_at"] >= g["newest"]:
            continue
        items = [i for i in cart_rows(g["id"]) if float(i["created_at"]) > now - CART_DAYS * 86400]
        if not items:
            continue
        with db() as con:  # marca antes de mandar: nunca sai dois e-mails do mesmo carrinho
            con.execute("UPDATE customers SET cart_reminded_at=? WHERE id=?", (now, g["id"]))
        send_email(g["email"], *cart_reminder_email(g, items))
        sent += 1
    if sent:
        print(f"[carrinho] {sent} lembrete(s) enviado(s)")
    return sent


# ---------- Limpeza das artes de pedidos já produzidos ----------
# 24 h depois do pedido, as artes grandes (chapa, artes de produção e originais)
# saem do Storage: a cópia que vale é a da pasta PEDIDOS no Google Drive. Só
# depois que o PC da impressão pegou o pedido (a etapa saiu de "Pago"); com o PC
# desligado no fim de semana, espera ele ligar. Ficam o pedido.json, as fotos de
# posição e o LEIA-ME (pequenos), e o registro do pedido no site.
PURGE_AFTER_HOURS = 24
PURGE_SALE_TYPES = ("DTF_ONLY", "DTF_UV", "FINISHED_SHIRT", "DTF_PLUS_SHIRT")  # arte digital o cliente baixa depois
PURGE_PREFIXES = ("ARTE_PRODUCAO", "ORIGINAL_")


def purge_order_files(row: dict[str, Any]) -> int:
    """Apaga as artes grandes de um pedido (disco e Storage). Devolve quantos arquivos."""
    folder = Path(row["folder_path"] or "")
    gone = 0
    if folder.is_dir():
        for p in folder.iterdir():
            if p.is_file() and p.name.startswith(PURGE_PREFIXES):
                p.unlink(missing_ok=True)
                gone += 1
    if STORE and row["folder_path"]:
        keys = [f["key"] for f in STORE.list_files(folder) if f["name"].startswith(PURGE_PREFIXES)]
        if keys:
            STORE.delete_keys(keys)
        gone = max(gone, len(keys))
    with db() as con:
        con.execute("UPDATE orders SET files_purged_at=? WHERE id=?", (time.time(), row["id"]))
    return gone


def purge_old_order_files() -> int:
    limit = time.time() - PURGE_AFTER_HOURS * 3600
    marks = ",".join("?" * len(PURGE_SALE_TYPES))
    with db() as con:
        rows = con.execute(
            f"""SELECT id, order_number, folder_path FROM orders
                WHERE payment_status='PAID' AND files_purged_at=0 AND created_at < ?
                  AND COALESCE(stage,'PAGO') != 'PAGO' AND sale_type IN ({marks})""",
            (limit, *PURGE_SALE_TYPES),
        ).fetchall()
    done = 0
    for r in rows:
        try:
            n = purge_order_files(dict(r))
            done += 1
            print(f"[limpeza] {r['order_number']}: {n} arquivo(s) apagado(s) do Storage")
        except Exception as exc:  # noqa: BLE001 - um pedido com problema não para os outros
            print(f"[limpeza] {r['order_number']} falhou: {exc}")
    return done


def cart_reminder_loop():
    time.sleep(120)  # deixa o servidor subir
    while True:
        for name, job in (("carrinho", cart_reminder_pass), ("limpeza", purge_old_order_files)):
            try:
                job()
            except Exception as exc:  # noqa: BLE001
                print(f"[{name}] falhou: {exc}")
        time.sleep(1800)


@app.on_event("startup")
def start_cart_reminders():
    # Roda no Render (uvicorn app:app) e no PC: lembrete de carrinho (só com
    # e-mail configurado) e limpeza das artes de pedidos já produzidos.
    threading.Thread(target=cart_reminder_loop, daemon=True).start()


@app.get("/api/cart/reminders/off", response_class=HTMLResponse)
def cart_reminders_off(c: str = "", t: str = ""):
    ok = bool(c) and hmac.compare_digest(t.encode(), cart_mail_token(c).encode())
    if ok:
        with db() as con:
            con.execute("UPDATE customers SET cart_mail_off=1 WHERE id=?", (c,))
    store = html_escape(str(CONFIG.get("store_name") or "Ripfire Studio"))
    msg = "Pronto: você não vai mais receber lembretes do carrinho." if ok else "Link inválido."
    return (f"<!doctype html><meta charset='utf-8'><meta name='viewport' content='width=device-width'>"
            f"<title>{store}</title><div style='font-family:Arial,sans-serif;max-width:480px;margin:60px auto;text-align:center'>"
            f"<h2>{store}</h2><p>{msg}</p><p><a href='/'>Voltar ao site</a></p></div>")


def reset_email(link: str, name: str, admin: bool) -> tuple[str, str, str]:
    store = str(CONFIG.get("store_name") or "Ripfire Studio")
    what = "do Admin da " + store if admin else "da sua conta na " + store
    subject = f"Redefinir senha {what}"
    text = (f"Olá{', ' + name if name else ''}!\n\nRecebemos um pedido para redefinir a senha {what}.\n"
            f"Para criar uma senha nova, abra o link abaixo (vale por 30 minutos e uma vez só):\n\n{link}\n\n"
            "Se não foi você, ignore este e-mail: sua senha continua a mesma.\n")
    safe_link = link.replace("&", "&amp;").replace('"', "&quot;")
    html = (f"<div style='font-family:Arial,sans-serif;max-width:520px;margin:auto;color:#222'>"
            f"<h2 style='margin:0 0 12px'>{store}</h2><p>Olá{', ' + name.replace('<', '') if name else ''}!</p>"
            f"<p>Recebemos um pedido para redefinir a senha {what}.</p>"
            f"<p><a href=\"{safe_link}\" style='display:inline-block;background:#9b59b6;color:#fff;padding:12px 20px;"
            f"border-radius:8px;text-decoration:none;font-weight:bold'>Criar senha nova</a></p>"
            f"<p style='font-size:13px;color:#666'>O link vale por 30 minutos e uma vez só. Se não foi você, "
            f"ignore este e-mail: sua senha continua a mesma.</p></div>")
    return subject, text, html


def reset_base(request: Request) -> str:
    return site_url() or str(request.base_url).rstrip("/")


def new_reset_token(kind: str, subject: str) -> str:
    token = secrets.token_urlsafe(32)
    now = time.time()
    with db() as con:
        con.execute("DELETE FROM password_resets WHERE created_at < ?", (now - 86400,))
        con.execute("UPDATE password_resets SET used=1 WHERE kind=? AND subject=?", (kind, subject))
        con.execute("INSERT INTO password_resets (token_hash, kind, subject, created_at, used) VALUES(?,?,?,?,0)",
                    (hashlib.sha256(token.encode()).hexdigest(), kind, subject, now))
    return token


def take_reset_token(token: str, kind: str) -> str:
    """Confere e queima o token. Devolve o id do cliente / usuário da equipe."""
    th = hashlib.sha256((token or "").encode()).hexdigest()
    with db() as con:
        row = con.execute("SELECT * FROM password_resets WHERE token_hash=? AND kind=?", (th, kind)).fetchone()
        if not row or row["used"] or time.time() - row["created_at"] > RESET_SECONDS:
            raise HTTPException(400, "Esse link de redefinição expirou ou já foi usado. Peça um novo.")
        con.execute("UPDATE password_resets SET used=1 WHERE token_hash=?", (th,))
    return row["subject"]


FORGOT_MESSAGE = "Se houver uma conta com esses dados, enviamos um link para o e-mail cadastrado. Confira também o spam."


class ForgotRequest(BaseModel):
    email: str = ""
    user: str = ""


class ResetRequest(BaseModel):
    token: str
    password: str


@app.post("/api/auth/forgot")
def customer_forgot(payload: ForgotRequest, request: Request) -> dict[str, Any]:
    if not mail_provider():
        # Sem e-mail: a loja manda o link pelo WhatsApp (Admin > Clientes > Link de nova senha).
        return {"ok": True, "by_whatsapp": True,
                "message": "Fale com a loja pelo WhatsApp: enviamos para o número da sua conta um link para criar a senha nova."}
    email = payload.email.strip().lower()
    check_rate_limit(f"forgot-ip:{client_ip(request)}", 10, 3600, "Muitos pedidos em pouco tempo. Tente mais tarde.")
    check_rate_limit(f"forgot-email:{email[:200]}", 3, 3600, "Já enviamos alguns links para esse e-mail. Aguarde um pouco.")
    with db() as con:
        row = con.execute("SELECT id, full_name, email FROM customers WHERE email=?", (email,)).fetchone()
    if row:
        link = f"{reset_base(request)}/?redefinir={new_reset_token('customer', row['id'])}"
        send_email(row["email"], *reset_email(link, str(row["full_name"]).split(" ")[0], admin=False))
    return {"ok": True, "message": FORGOT_MESSAGE}


@app.post("/api/auth/reset")
def customer_reset(payload: ResetRequest, request: Request) -> dict[str, Any]:
    check_rate_limit(f"reset-ip:{client_ip(request)}", 20, 3600, "Muitas tentativas. Tente mais tarde.")
    check_new_password(payload.password)
    customer_id = take_reset_token(payload.token, "customer")
    with db() as con:
        con.execute("UPDATE customers SET password_hash=? WHERE id=?", (hash_password(payload.password), customer_id))
        con.execute("DELETE FROM customer_sessions WHERE customer_id=?", (customer_id,))
        row = con.execute("SELECT * FROM customers WHERE id=?", (customer_id,)).fetchone()
    if not row:
        raise HTTPException(400, "Conta não encontrada.")
    login_ok([f"login-email:{row['email'][:200]}"])
    return new_session(dict(row))


@app.post("/api/admin/forgot")
def staff_forgot(payload: ForgotRequest, request: Request) -> dict[str, Any]:
    if not mail_provider():
        return {"ok": True, "message": "Peça a outro admin um link de nova senha (Admin > Segurança). "
                                       "Se o seu login está no config.json, gere uma senha nova em "
                                       "/static/gerar-hash.html e troque o \"key\" no config.json do Render."}
    who = (payload.user or payload.email).strip()
    check_rate_limit(f"forgot-ip:{client_ip(request)}", 10, 3600, "Muitos pedidos em pouco tempo. Tente mais tarde.")
    check_rate_limit(f"forgot-staff:{who.lower()[:100]}", 3, 3600, "Já enviamos alguns links. Aguarde um pouco.")
    with db() as con:
        row = con.execute("SELECT username, email FROM staff_users WHERE (username=? OR lower(email)=?) AND email!=''",
                          (who, who.lower())).fetchone()
    if row:
        link = f"{reset_base(request)}/?redefinir-admin={new_reset_token('staff', row['username'])}"
        send_email(row["email"], *reset_email(link, row["username"], admin=True))
    return {"ok": True, "message": FORGOT_MESSAGE}


@app.post("/api/admin/reset")
def staff_reset(payload: ResetRequest, request: Request) -> dict[str, Any]:
    """Troca a senha da equipe. O 2FA continua: só o e-mail não basta para entrar."""
    check_rate_limit(f"reset-ip:{client_ip(request)}", 20, 3600, "Muitas tentativas. Tente mais tarde.")
    check_staff_password_rules(payload.password)
    user = take_reset_token(payload.token, "staff")
    with db() as con:
        con.execute("UPDATE staff_users SET password_hash=? WHERE username=?", (hash_password(payload.password), user))
        con.execute("DELETE FROM staff_sessions WHERE username=?", (user,))
    login_ok([f"admin-user:{user.lower()[:100]}"])
    return {"ok": True, "user": user, "two_factor": staff_has_2fa(user)}


@app.post("/api/admin/customers/{customer_id}/reset-link")
def admin_customer_reset_link(customer_id: str, request: Request,
                              staff: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    """Link de nova senha que o Admin manda pelo WhatsApp (sem e-mail configurado)."""
    with db() as con:
        row = con.execute("SELECT id, full_name, phone FROM customers WHERE id=?", (customer_id,)).fetchone()
    if not row:
        raise HTTPException(404, "Cliente não encontrado.")
    link = f"{reset_base(request)}/?redefinir={new_reset_token('customer', row['id'])}"
    print(f"[senha] {staff['user']} gerou link de nova senha para o cliente {row['id']}")
    return {"link": link, "minutes": RESET_SECONDS // 60, "name": row["full_name"], "phone": row["phone"]}


@app.post("/api/admin/staff/{user}/reset-link")
def admin_staff_reset_link(user: str, request: Request, staff: dict[str, Any] = Depends(require_admin)) -> dict[str, Any]:
    if user == staff["user"]:
        raise HTTPException(400, "Para a sua própria senha, use o Esqueci minha senha ou peça a outro admin.")
    if user in config_staff(include_disabled=True) or not staff_account(user):
        raise HTTPException(400, "Só para usuários criados no Admin.")
    link = f"{reset_base(request)}/?redefinir-admin={new_reset_token('staff', user)}"
    print(f"[senha] {staff['user']} gerou link de nova senha para {user}")
    return {"link": link, "minutes": RESET_SECONDS // 60, "name": user, "phone": ""}


def plaintext_admin_users() -> list[str]:
    logins = [(CONFIG.get("admin_user"), CONFIG.get("admin_key"))]
    logins += [(a.get("user"), a.get("key")) for a in CONFIG.get("admins") or []]
    return [str(u) for u, k in logins if u and k and not str(k).startswith((PWD_SCHEME + "$", "TROQUE-"))]


# ---------- Rotas fechadas por padrão ----------
# Toda rota exige login (Admin ou cliente), menos as desta lista. Rota nova que
# esqueceu o Depends(require_admin/require_customer) e não está aqui faz o
# servidor recusar a subir, dizendo qual é: nada fica público sem querer.
PUBLIC_ROUTES = {
    # Páginas do site
    ("GET", "/"), ("HEAD", "/"), ("GET", "/favicon.ico"), ("GET", "/robots.txt"), ("GET", "/privacidade"), ("GET", "/termos"),
    ("GET", "/reembolso"), ("GET", "/lgpd"),
    # Vitrine (o que qualquer visitante vê)
    ("GET", "/api/config"), ("GET", "/api/artworks"), ("GET", "/api/shirt-mockups"), ("GET", "/api/library"),
    ("GET", "/api/library/categories/{category_id}/arts"), ("GET", "/api/library/arts/{art_id}/thumb"),
    ("GET", "/media/{file_path:path}"),
    # Entrar, criar conta e sair (com limite de tentativas)
    ("POST", "/api/auth/login"), ("POST", "/api/auth/register"), ("POST", "/api/admin/login"),
    ("POST", "/api/auth/forgot"), ("POST", "/api/auth/reset"), ("POST", "/api/admin/forgot"), ("POST", "/api/admin/reset"), ("POST", "/api/auth/google"), ("POST", "/api/auth/logout"),
    # Pagamentos: conferidos pelo segredo do webhook ou consultando a API do Mercado Pago
    ("POST", "/api/payments/webhook"), ("POST", "/api/payments/mercadopago"),
    # LGPD (vale também pra quem não tem conta) e contagem anônima de visitas
    ("POST", "/api/lgpd/requests"), ("POST", "/api/metrics/hit"),
    # Desligar o lembrete de carrinho pelo link do e-mail (conferido pelo token)
    ("GET", "/api/cart/reminders/off"),
    # Foto do perfil: o link é assinado (só quem recebeu o link abre)
    ("GET", "/api/avatar/{customer_id}/{sig}.webp"),
}
AUTH_DEPENDENCIES = {"require_admin", "require_admin_setup", "require_staff", "require_staff_login", "require_customer", "require_art_viewer", "require_buyer"}


def unprotected_routes() -> list[str]:
    from fastapi.routing import APIRoute

    def names(dep: Any) -> set[str]:
        out: set[str] = set()
        for sub in dep.dependencies:
            out.add(getattr(sub.call, "__name__", ""))
            out |= names(sub)
        return out

    found = []
    for route in app.routes:
        if not isinstance(route, APIRoute) or names(route.dependant) & AUTH_DEPENDENCIES:
            continue
        for method in route.methods:
            if (method, route.path) not in PUBLIC_ROUTES:
                found.append(f"{method} {route.path}")
    return found


if unprotected_routes():
    raise RuntimeError("Rota sem login e fora de PUBLIC_ROUTES: " + ", ".join(unprotected_routes())
                       + ". Adicione Depends(require_admin/require_customer) ou, se for pública mesmo, inclua em PUBLIC_ROUTES.")


if __name__ == "__main__" and "--hash-senha" in sys.argv:
    # python app.py --hash-senha → pede a senha (sem mostrar na tela) e imprime
    # o hash pra colar no "admin_key" (ou "key" de "admins") do config.json.
    import getpass
    first = getpass.getpass("Nova senha do admin: ")
    if len(first) < 12:
        sys.exit("Use pelo menos 12 caracteres na senha do admin.")
    if password_problem(first, strong=True):
        sys.exit(password_problem(first, strong=True))
    if getpass.getpass("Repita a senha: ") != first:
        sys.exit("As senhas não conferem.")
    print("\nCole no config.json (entre aspas):\n" + hash_password(first))
    sys.exit(0)

if __name__ == "__main__" and "--restaurar" in sys.argv:
    args = sys.argv[sys.argv.index("--restaurar") + 1:]
    if not args:
        print("Uso: python app.py --restaurar <arquivo .db>\nBackups disponíveis (do mais novo):")
        for b in list_backups()[:15]:
            print("  " + str(b))
        sys.exit(0)
    restore_database(Path(args[0]))
    sys.exit(0)

if __name__ == "__main__":
    import uvicorn
    if BACKUP_CFG.get("enabled", True) and not IS_PG:
        threading.Thread(target=backup_loop, daemon=True).start()
    if plaintext_admin_users():
        print("[aviso] Senha de admin em texto no config.json (" + ", ".join(plaintext_admin_users()) + ")."
              " Gere o hash com: python app.py --hash-senha")
    # No PC fica em 127.0.0.1:8787. No servidor também: quem recebe o público
    # é o nginx, que repassa pra cá (HOST e PORT mudam pelo .env se precisar).
    uvicorn.run(app, host=os.getenv("HOST", "127.0.0.1"), port=int(os.getenv("PORT", "8787")))
