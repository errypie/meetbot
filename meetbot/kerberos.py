"""Kerberos для EWS через системный MIT GSSAPI и KCM текущего пользователя."""
from __future__ import annotations

import base64
import ctypes as C
import os
from functools import lru_cache
from urllib.parse import urlsplit

from exchangelib.protocol import Protocol
from requests.adapters import HTTPAdapter


class GssError(RuntimeError):
    pass


class _Buffer(C.Structure):
    _fields_ = [("length", C.c_size_t), ("value", C.c_void_p)]


class _Oid(C.Structure):
    _fields_ = [("length", C.c_uint32), ("elements", C.c_char_p)]


# DER-содержимое OID: GSS_C_NT_HOSTBASED_SERVICE и механизм Kerberos V5.
_HOSTBASED = _Oid(10, b"\x2a\x86\x48\x86\xf7\x12\x01\x02\x01\x04")
_KRB5 = _Oid(9, b"\x2a\x86\x48\x86\xf7\x12\x01\x02\x02")
_STATUS = C.POINTER(C.c_uint32)
_HANDLE = C.c_void_p
_HANDLE_OUT = C.POINTER(_HANDLE)
_BUFFER = C.POINTER(_Buffer)
_OID = C.POINTER(_Oid)


@lru_cache(maxsize=1)
def _gssapi():
    # Запрещаем MIT GSSAPI получать TGT из клиентского keytab при пустом кэше.
    os.environ["KRB5_CLIENT_KTNAME"] = "MEMORY:meetbot-empty"
    try:
        lib = C.CDLL("libgssapi_krb5.so.2")
    except OSError as exc:
        raise GssError("Kerberos/KCM требует libgssapi_krb5.so.2 на рабочем АРМ") from exc
    signatures = {
        "gss_import_name": (_STATUS, _BUFFER, _OID, _HANDLE_OUT),
        "gss_init_sec_context": (
            _STATUS, _HANDLE, _HANDLE_OUT, _HANDLE, _OID, C.c_uint32, C.c_uint32,
            _HANDLE, _BUFFER, C.POINTER(_OID), _BUFFER, _STATUS, _STATUS,
        ),
        "gss_release_buffer": (_STATUS, _BUFFER),
        "gss_release_name": (_STATUS, _HANDLE_OUT),
        "gss_delete_sec_context": (_STATUS, _HANDLE_OUT, _BUFFER),
        "gss_krb5_ccache_name": (_STATUS, C.c_char_p, _HANDLE_OUT),
    }
    for name, args in signatures.items():
        function = getattr(lib, name)
        function.argtypes = args
        function.restype = C.c_uint32
    return lib


def _check(operation, major, minor):
    if major:
        raise GssError("{}: major=0x{:08x}, minor=0x{:08x}. Проверьте доменную SSO-сессию и KCM."
                       .format(operation, major, minor.value))


def _negotiate_token(host: str) -> str:
    lib = _gssapi()
    minor, cleanup = C.c_uint32(), C.c_uint32()
    name, context = _HANDLE(), _HANDLE()
    output = _Buffer()
    service = C.create_string_buffer("HTTP@{}".format(host).encode("ascii"))
    target = _Buffer(len(service) - 1, C.cast(service, _HANDLE))
    # Настройка GSSAPI действует для текущего потока. Сокет выбирает krb5.conf АРМ.
    previous = _HANDLE()
    major = lib.gss_krb5_ccache_name(C.byref(minor), b"KCM:", C.byref(previous))
    _check("gss_krb5_ccache_name", major, minor)
    previous_name = C.cast(previous, C.c_char_p).value
    try:
        major = lib.gss_import_name(C.byref(minor), C.byref(target), C.byref(_HOSTBASED), C.byref(name))
        _check("gss_import_name", major, minor)
        major = lib.gss_init_sec_context(
            C.byref(minor), None, C.byref(context), name, C.byref(_KRB5), 0, 0,
            None, None, None, C.byref(output), None, None,
        )
        _check("gss_init_sec_context", major, minor)
        if not output.value or not output.length:
            raise GssError("GSSAPI не вернул токен Kerberos")
        return base64.b64encode(C.string_at(output.value, output.length)).decode("ascii")
    finally:
        if output.value:
            lib.gss_release_buffer(C.byref(cleanup), C.byref(output))
        if context:
            lib.gss_delete_sec_context(C.byref(cleanup), C.byref(context), None)
        if name:
            lib.gss_release_name(C.byref(cleanup), C.byref(name))
        lib.gss_krb5_ccache_name(C.byref(cleanup), previous_name, None)


class _KerberosAdapter(HTTPAdapter):
    def __init__(self, endpoint, ca_bundle, **kwargs):
        super().__init__(**kwargs)
        self.endpoint = endpoint
        self.host = urlsplit(endpoint).hostname
        self.ca_bundle = ca_bundle

    def send(self, request, **kwargs):
        if request.url != self.endpoint:
            raise GssError("Kerberos разрешён только для настроенного HTTPS-адреса EWS")
        kwargs["verify"] = self.ca_bundle or True
        # Токен создаётся на каждый запрос и снимается до логирования exchangelib.
        request.headers["Authorization"] = "Negotiate " + _negotiate_token(self.host)
        try:
            return super().send(request, **kwargs)
        finally:
            request.headers.pop("Authorization", None)


class KerberosProtocol(Protocol):
    @classmethod
    def _cache_key(cls, config):
        return config.service_endpoint, (cls, config.ca_bundle)

    def create_session(self):
        session = super().create_session()
        session.trust_env = False  # не загружать логин и пароль из .netrc
        endpoint = self.service_endpoint
        session.get_adapter(endpoint).close()
        session.mount(endpoint, _KerberosAdapter(endpoint, self.config.ca_bundle))
        return session
