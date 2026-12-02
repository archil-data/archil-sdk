"""The git client classes wrapped by synchronicity into blocking-plus-async
interfaces, kept apart so the stub generator emits a stub for this module only
(the same pattern as ``archil._wrapped``)."""

from .._synchronizer import synchronizer
from ._client import _ArchilGit, _Repo, _Repos, _Tokens, _Webhook

Repo = synchronizer.wrap(_Repo, name="Repo", target_module=__name__)
Repos = synchronizer.wrap(_Repos, name="Repos", target_module=__name__)
Tokens = synchronizer.wrap(_Tokens, name="Tokens", target_module=__name__)
Webhook = synchronizer.wrap(_Webhook, name="Webhook", target_module=__name__)
ArchilGit = synchronizer.wrap(_ArchilGit, name="ArchilGit", target_module=__name__)
