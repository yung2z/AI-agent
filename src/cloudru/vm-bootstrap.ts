import { mkdir, readFile, writeFile, stat, chmod } from "node:fs/promises";
import path from "node:path";
import { userInfo } from "node:os";
import { z } from "zod";
import { randomBytes } from "node:crypto";
import { runProcess } from "../sandbox/process.js";

export function bootstrapCloudConfig(clientPublicKey: string, hostPublicKey: string, hostPrivateKey: string): string {
  for (const key of [clientPublicKey, hostPublicKey]) if (!/^ssh-ed25519 [A-Za-z0-9+/=]+(?: [a-zA-Z0-9@._-]+)?$/.test(key)) throw new Error("Недопустимый публичный ключ SSH.");
  if (!/^-----BEGIN OPENSSH PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+\n-----END OPENSSH PRIVATE KEY-----\n?$/.test(hostPrivateKey)) throw new Error("Недопустимый ключ идентификации VM.");
  // Only generated machine identity is bootstrapped here. No DB or cloud credentials.
  return `#cloud-config
ssh_pwauth: false
disable_root: true
ssh_deletekeys: true
ssh_keys:
  ed25519_private: ${JSON.stringify(hostPrivateKey)}
  ed25519_public: ${JSON.stringify(hostPublicKey)}
users:
  - name: deployagent
    lock_passwd: true
    shell: /bin/bash
    sudo: ALL=(ALL) NOPASSWD:ALL
    ssh_authorized_keys:
      - ${JSON.stringify(clientPublicKey)}
package_update: true
packages:
  - docker.io
  - python3
  - caddy
write_files:
  - path: /etc/systemd/system/deploy-agent-imds-block.service
    owner: root:root
    permissions: '0644'
    content: |
      [Unit]
      Description=Block container access to instance metadata
      Before=docker.service

      [Service]
      Type=oneshot
      ExecStart=/bin/sh -ec '/usr/sbin/iptables -N DOCKER-USER 2>/dev/null || true; /usr/sbin/iptables -C DOCKER-USER -d 169.254.0.0/16 -j REJECT 2>/dev/null || /usr/sbin/iptables -I DOCKER-USER -d 169.254.0.0/16 -j REJECT'
      RemainAfterExit=yes

      [Install]
      WantedBy=multi-user.target
runcmd:
  - [systemctl, daemon-reload]
  - [systemctl, enable, --now, deploy-agent-imds-block.service]
  - [systemctl, enable, --now, docker]
  - [systemctl, stop, caddy]
`;
}
export async function prepareVmIdentity(directory: string, signal: AbortSignal, execute = runProcess) {
  const sshDirectory = path.join(directory, "vm-ssh");
  await mkdir(sshDirectory, { recursive: true, mode: 0o700 });
  if (process.platform === "win32") {
    await execute("icacls", [sshDirectory, "/inheritance:r", "/grant:r", `${userInfo().username}:(OI)(CI)F`], { signal, label: "Защита ключей VM" });
  }
  const clientKey = path.join(sshDirectory, "client"), hostKey = path.join(sshDirectory, "host");
  for (const file of [clientKey, hostKey]) {
    try { if (!(await stat(file)).isFile()) throw new Error("Недопустимый файл ключа VM."); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await execute("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "deploy-agent", "-f", file], { signal, label: "Создание ключей VM" });
    }
    if (process.platform !== "win32") {
      await chmod(file, 0o600);
      const info = await stat(file);
      if ((info.mode & 0o077) !== 0) throw new Error("Не удалось защитить закрытый ключ VM.");
    } else {
      await execute("icacls", [file, "/inheritance:r", "/grant:r", `${userInfo().username}:F`], { signal, label: "Защита ключей VM" });
    }
  }
  const clientPublicKey = (await readFile(`${clientKey}.pub`, "utf8")).trim();
  const hostPublicKey = (await readFile(`${hostKey}.pub`, "utf8")).trim();
  const hostPrivateKey = (await readFile(hostKey, "utf8")).replace(/\r\n/g, "\n");
  return { identityFile: clientKey, hostPublicKey, clientPublicKey,
    cloudInit: bootstrapCloudConfig(clientPublicKey, hostPublicKey, hostPrivateKey) };
}
/** Keep generated managed-DB credentials stable across interrupted retries without journaling the secret. */
export async function loadManagedDatabasePassword(directory: string, execute = runProcess): Promise<string> {
  const sshDirectory = path.join(directory, "vm-ssh");
  const filename = path.join(sshDirectory, "managed-db-password");
  let password: string;
  try { password = (await readFile(filename, "utf8")).trim(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    password = randomBytes(32).toString("hex");
    try { await writeFile(filename, `${password}\n`, { flag: "wx", mode: 0o600 }); }
    catch (writeError) {
      if ((writeError as NodeJS.ErrnoException).code !== "EEXIST") throw writeError;
      password = (await readFile(filename, "utf8")).trim();
    }
  }
  if (!/^[a-f0-9]{64}$/.test(password)) throw new Error("Недопустимые локальные учётные данные PostgreSQL.");
  if (process.platform === "win32") await execute("icacls", [filename, "/inheritance:r", "/grant:r", `${userInfo().username}:F`], { label: "Защита секрета PostgreSQL" });
  else await chmod(filename, 0o600);
  return password;
}
export async function pinVmHost(directory: string, host: string, hostPublicKey: string): Promise<string> {
  z.ipv4().parse(host);
  if (!/^ssh-ed25519 [A-Za-z0-9+/=]+(?: [a-zA-Z0-9@._-]+)?$/.test(hostPublicKey)) throw new Error("Недопустимый ключ VM.");
  const filename = path.join(directory, "vm-ssh", "known_hosts");
  await writeFile(filename, `${host} ${hostPublicKey}\n`, { mode: 0o600 });
  return filename;
}
