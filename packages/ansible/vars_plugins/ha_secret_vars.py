# runPlaybook (src/index.ts) points ANSIBLE_VARS_PLUGINS at this folder whenever it hands
# over secret variables.
DOCUMENTATION = r"""
name: ha_secret_vars
short_description: The secret variables runPlaybook hands over, held by ansible-playbook alone
description:
  - runPlaybook puts the secret variables, as JSON, in the environment variable
    HA_ANSIBLE_SECRET_VARS of ansible-playbook. The first time Ansible reads a host's
    variables, which it does before it starts any connection or task, this plugin takes that
    variable out of the environment and serves the values as the host variable
    C(ha_secret_vars). Every program Ansible starts after that, ssh and its master included,
    gets an environment without them.
  - The values are marked unsafe, so Ansible never reads one as a template.
"""

import json
import os

from ansible.plugins.vars import BaseVarsPlugin
from ansible.utils.unsafe_proxy import wrap_var

_VARIABLE = "HA_ANSIBLE_SECRET_VARS"

# The environment variable can be taken only once, so the values live in the module, which
# every instance of the plugin shares.
_secrets = None


class VarsModule(BaseVarsPlugin):
    def get_vars(self, loader, path, entities, cache=True):
        global _secrets
        if _secrets is None:
            _secrets = wrap_var(json.loads(os.environ.pop(_VARIABLE, "{}")))
        return {"ha_secret_vars": _secrets} if _secrets else {}
