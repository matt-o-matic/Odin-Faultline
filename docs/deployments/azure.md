# Azure migration guide

Run the Faultline Hub on one Ubuntu VM with a static public IPv4 address.
Apache terminates HTTPS and routes requests to the portal, broker and Keycloak.
Docker Compose keeps PostgreSQL and broker data on the VM's managed disk.
macOS, Windows and Linux Devices connect over HTTPS from their own machines.

Use this path for a **new Hub** or a **move from another host**. A move keeps
the existing HTTPS origin and requires downtime for a consistent copy. This
design has one failure domain. Azure Database for PostgreSQL, Blob Storage,
Entra ID and Container Apps each require separate application or deployment
changes to replace components in the [production stack](../../deploy/ubuntu/compose.production.yml).

## 1. Plan the destination

Choose an Azure subscription and region approved for the data. Use a dedicated
resource group, for example `rg-faultline`. You need rights to manage its VM,
network, disk and backup policy, plus access to the authoritative DNS zone.
Budget for compute, the disk, public IPv4, backups, logs and outbound traffic.

Choose two DNS names you control. In these guides `SSH_HOST` is a new name
used only by the operator, and `HUB_FQDN` is the public application name used
by Devices. For a move, lower the application record's TTL (for example to
300 seconds) at least one **old** TTL in advance. Record the old address.
Leave that record pointing at the source while staging.

## 2. Build the network

1. In the Azure portal, create a virtual network and a dedicated subnet in
   the resource group. Choose ranges that do not overlap connected networks.
2. Create a regional [Standard static IPv4 address](https://learn.microsoft.com/en-us/azure/virtual-network/ip-services/virtual-network-public-ip-address).
   Attach it to the VM's primary NIC in step 3. This provides an
   [explicit outbound path](https://learn.microsoft.com/en-us/azure/virtual-network/ip-services/default-outbound-access)
   on a direct internet route. Check effective routes if a firewall or
   NAT gateway controls egress.
3. Create a [network security group](https://learn.microsoft.com/en-us/azure/virtual-network/network-security-groups-overview)
   for the dedicated subnet and associate it. Set source port and destination
   address to `Any`. Add these inbound rules in priority order.

| Priority | Source | Protocol | Destination port | Action |
| --- | --- | --- | --- | --- |
| 100 | Operator's fixed public IPv4 address as a `/32` | TCP | 22 | Allow |
| 110 | Internet | TCP | 80 | Allow |
| 120 | Internet | TCP | 443 | Allow |
| 200 | Any | Any | Any | Deny |

The final rule takes precedence over Azure's default virtual network allow.
If the VM reaches its own public address from a private source, allow just
the VM's private `/32` to ports 80 and 443 before that deny. For a controlled
cutover, initially restrict 443 to the operator, the Hub's own egress and
approved test clients. Keep port 80 reachable for certificate validation.
Never open PostgreSQL, Docker or ports 9680 through 9686 to the network.

## 3. Create and identify the VM

Follow [Create a Linux VM in the Azure portal](https://learn.microsoft.com/en-us/azure/virtual-machines/linux/quick-create-portal)
with these settings. Skip the quickstart's web server installation.

| Setting | Value |
| --- | --- |
| Image and size | Canonical Ubuntu Server 24.04 LTS, x64 Gen2. [Standard_D4s_v5](https://learn.microsoft.com/en-us/azure/virtual-machines/sizes/general-purpose/dsv5-series) is a starting point at 4 vCPUs and 16 GiB. |
| Administrator | `ubuntu` with an operator SSH public key. Disable password login. |
| Disk | Persistent [encrypted managed OS disk](https://learn.microsoft.com/en-us/azure/virtual-machines/disk-encryption), for example 128 GiB Premium SSD. Size for database growth, artifacts, images and restore space. Avoid ephemeral or temporary storage. |
| Networking | Select the subnet and reserved public IP. Choose no additional public inbound rules and no second NIC security group when using the subnet group above. |
| Management | Enable boot diagnostics. Keep automatic shutdown disabled. Use managed identity only for required Azure access. |

Check the NIC's [effective security rules](https://learn.microsoft.com/en-us/azure/network-watcher/effective-security-rules-overview), including any
other subnet policies. From an operator shell with Azure CLI authenticated,
set `RG` and `VM` to the resource group and VM names and verify the result.

```bash
az account show --query '{subscription:name,id:id}' -o table
az vm show -d -g "${RG:?}" -n "${VM:?}" \
  --query '{state:powerState,public:publicIps,private:privateIps}' -o table
```

Confirm the public IP matches the reserved address. In
[Azure DNS](https://learn.microsoft.com/en-us/azure/dns/dns-getstarted-portal)
or your existing authoritative zone, point the `SSH_HOST` A record at it.
For a **new Hub**, point `HUB_FQDN` there too. Leave the application record
alone for a **move**. Creating a second zone without delegation has no effect.

On the correct VM, use **Operations → [Run command](https://learn.microsoft.com/en-us/azure/virtual-machines/linux/run-command)
→ RunShellScript** to obtain the host's public key fingerprint.

```bash
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

Compare it with the ED25519 fingerprint on first SSH connection before
trusting the host. Keep secrets out of Run Command, custom data and logs.

## 4. Install or migrate Faultline

If using [Azure Key Vault](https://learn.microsoft.com/en-us/azure/key-vault/general/rbac-guide),
give the provisioning identity read access only to the necessary secrets,
for example through **Key Vault Secrets User** on a dedicated vault. Deliver
the files through your secret provisioning process. The Hub reads local
files and does not fetch Key Vault references automatically.

Continue with [Stage the destination](cloud-migration.md#stage-the-destination).
Choose the fresh-install or existing-Hub path there, then complete TLS,
activation and acceptance. During cutover, change only the application A
record to the static IP. Keep the old VM and disk available for
[rollback](cloud-migration.md#roll-back-a-move).

## 5. Operate the Azure Hub

- Configure [Azure Backup](https://learn.microsoft.com/en-us/azure/backup/quick-backup-vm-portal)
  for the VM in a Recovery Services vault. Include every persistent data disk,
  set retention, and test a restore on an isolated network. Keep a separate
  coordinated backup of application data, identity and secrets.
- Alert in Azure Monitor on VM availability and failed backups. Collect guest
  filesystem usage if using Azure Monitor Agent. Check the HTTPS origin
  externally and alert on certificate expiry and failed Device reconnects.
- If SSH works but staging cannot install packages, check effective routes,
  outbound NSG rules and name resolution. If certificate setup fails, compare
  DNS answers on the VM and off-network. Check for a conflicting private
  DNS zone, an old AAAA record or a second NSG blocking HTTP.
