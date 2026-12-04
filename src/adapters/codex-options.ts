export const codexContextArgs = [
  '--disable','multi_agent',
  '-c','features.multi_agent_v2=false',
  '-c','agents.enabled=false',
  '-c','features.apps=false',
  '-c','features.plugins=false',
  '-c','features.hooks=false',
  '-c','features.plugin_hooks=false',
  '-c','features.skip_host_skill_discovery=true',
  '-c','skills.include_instructions=false',
  '-c','project_doc_max_bytes=0'
] as const;
