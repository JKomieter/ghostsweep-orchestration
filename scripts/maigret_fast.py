"""Runs Maigret with one shared TLS context.

Maigret builds a new default context for every site it checks, and each one reloads the full list of trusted
certificates. On our server that turned a full scan of 3,000+ sites from about 8 minutes into 20 to 30.
Every context it builds is set up the same way, so sharing one doesn't change what is checked.
"""
import ssl
import sys

_create = ssl.create_default_context
_shared = None


def shared_default_context(*args, **kwargs):
    global _shared
    if args or kwargs:
        return _create(*args, **kwargs)
    if _shared is None:
        _shared = _create()
    return _shared


ssl.create_default_context = shared_default_context

if __name__ == "__main__":
    from maigret.maigret import run

    sys.exit(run())
