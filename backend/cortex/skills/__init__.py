"""Skill registry: named instruction packs the user invokes with a ``/<name>`` command.

Package layout (the flat ``skills.X`` API is unchanged for consumers):

- :mod:`~cortex.skills.model`   — four-source design, constants, ``Skill``, SKILL.md parsing
- :mod:`~cortex.skills.store`   — hidden stores, scanning, list/resolve (builtin > custom > installed)
- :mod:`~cortex.skills.market`  — shared-library lifecycle: publish/install/update/uninstall
- :mod:`~cortex.skills.editor`  — my-skills CRUD (agent save_skill + Explore edit/upload)
- :mod:`~cortex.skills.prompt`  — ``/<name>`` parsing, workspace sync, prompt injection

See :mod:`~cortex.skills.model` for the full design notes.
"""
from .. import config, files  # noqa: F401 (re-exported: the test suite patches their attrs)
from . import editor, market, model, prompt, store  # noqa: F401
from .model import (  # noqa: F401
    BUILTIN_DIR,
    CATEGORY_RE,
    MAX_DESCRIPTION_CHARS,
    MAX_LIST_ITEMS,
    MAX_SHARED_SKILL_BYTES,
    MAX_SHARED_SKILLS,
    MAX_SKILL_BODY_CHARS,
    MAX_SKILL_FILE_BYTES,
    MAX_USER_SKILLS,
    NAME_RE,
    SHARED_META_FILE,
    SKILL_CMD_RE,
    WS_SKILLS_DIRNAME,
    Skill,
    builtin_skills,
    clear_cache,
    parse_skill_md,
)
from .store import (  # noqa: F401
    available_skills,
    installed_root,
    installed_skills,
    list_skills,
    my_skills_root,
    resolve_skill,
    shared_dir,
    shared_skills,
    user_skills,
)
from .market import (  # noqa: F401
    delete_skill,
    has_skill_update,
    install_skill,
    publish_skill,
    restore_skill,
    uninstall_skill,
    unpublish_skill,
    update_skill,
)
from .editor import (  # noqa: F401
    create_my_skill,
    edit_my_skill,
    get_my_skill_content,
    save_my_skill,
    upload_my_skill,
)
from .prompt import (  # noqa: F401
    format_skill_list,
    parse_skill_command,
    skill_prompt_section,
    sync_skill_to_workspace,
)


from .versions import history, rollback, serialized

# Serialize changes which can replace or remove an active private package.
publish_skill = serialized(publish_skill)
unpublish_skill = serialized(unpublish_skill)
delete_skill = serialized(delete_skill)
uninstall_skill = serialized(uninstall_skill)
update_skill = serialized(update_skill)
restore_skill = serialized(restore_skill)
install_skill = serialized(install_skill)
