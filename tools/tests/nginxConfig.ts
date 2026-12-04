/** Keep quoted and escaped hashes when removing nginx configuration comments. */
export function stripNginxComments(config: string): string {
  return config.replace(
    /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\\[\s\S]|#[^\r\n]*/g,
    token => token.startsWith("#") ? "" : token,
  );
}

/** Select the TLS block for one virtual host in the deployment template. */
export function nginxTlsServer(config: string, hostname: string): string {
  const servers = config.match(/^([ \t]*)server[ \t]*\{[\s\S]*?^\1\}[ \t]*$/gm) ?? [];
  const matches = servers.filter(block => {
    const names = /^\s*server_name\s+([^;]+);\s*$/m.exec(block)?.[1]?.trim().split(/\s+/);
    return names?.includes(hostname) && /^\s*listen\s+443\s+ssl;\s*$/m.test(block);
  });
  if (matches.length !== 1) throw new Error(`Expected one TLS server for ${hostname}, found ${matches.length}`);
  return matches[0]!;
}
