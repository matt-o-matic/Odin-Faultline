# AWS migration guide

Run the Faultline Hub on one Ubuntu EC2 instance with an Elastic IP and
encrypted EBS storage. Apache serves HTTPS, including Device WebSockets.
The [production Compose file](../../deploy/ubuntu/compose.production.yml)
runs the portal, broker, PostgreSQL and Keycloak on the same instance.
The macOS, Windows and Linux clients run on separate machines.

A **new Hub** starts with an empty Device catalog. A **move** preserves the
existing origin, identities and catalog during a maintenance window. Both
paths use a single instance in one Availability Zone. Replacing parts of
this stack with RDS, S3, Cognito or ECS requires a separate design and tests.

## 1. Choose the account, Region and names

Use a dedicated deployment role in an account and Region approved for the
data. You need permission to provision EC2, EBS and networking, manage
backups, and edit the authoritative DNS records. Budget for the instance,
EBS, public IPv4, snapshots, logs and outbound traffic.

Reserve a separate DNS name for administrative SSH (`SSH_HOST`). Use
`HUB_FQDN` for the public application name. When moving, retain the existing
application name, record its previous IP and TTL, then lower its TTL (for
example to 300 seconds). Wait out the previous TTL before cutover. Keep
the application pointed at the old host during staging.

## 2. Prepare VPC access

1. Choose a VPC with DNS resolution enabled and a
   [public subnet](https://docs.aws.amazon.com/vpc/latest/userguide/VPC_Internet_Gateway.html).
   Attach an internet gateway to the VPC and verify that the subnet's
   associated route table sends `0.0.0.0/0` to that gateway. A route to a
   NAT gateway alone cannot receive inbound HTTPS.
2. Create a dedicated [security group](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/security-group-rules-reference.html).
   Give it only these inbound rules. Check that subnet network ACLs allow
   request and return traffic, including ephemeral response ports.

| Protocol | Port | IPv4 source | Purpose |
| --- | --- | --- | --- |
| TCP | 22 | Operator's fixed public address as a `/32` | Deployment over SSH |
| TCP | 80 | `0.0.0.0/0` | Certificate issuance, renewal and HTTPS redirect |
| TCP | 443 | `0.0.0.0/0` | Console, API, identity, WebSockets and downloads |

For a controlled cutover, initially limit 443 to the operator, the instance's
own address and approved test clients. Allow the Hub to reach its HTTPS name
from the instance. Never expose PostgreSQL, the Docker daemon or ports 9680
through 9686. Security group permissions are additive. Remove the launch
wizard's default group if it grants broader access.

In **EC2 → Elastic IPs**, [allocate an Elastic IP](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/elastic-ip-addresses-eip.html)
in the same Region and network border group as the planned instance.

## 3. Launch the instance

Open **EC2 → Instances → [Launch instance](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/EC2_GetStarted.html)**.
Use the following settings.

| Setting | Value |
| --- | --- |
| AMI | [Canonical Ubuntu Server](https://documentation.ubuntu.com/aws/aws-how-to/instances/find-ubuntu-images/) 24.04 LTS, 64-bit x86, HVM, EBS-backed. Verify the publisher and regional image ID. |
| Instance type | Start with [m7i.xlarge](https://docs.aws.amazon.com/ec2/latest/instancetypes/gp.html) or a comparable 4 vCPU, 16 GiB instance. Measure actual workload and disk demand. |
| Key pair | Select the operator's regional key pair. Canonical's SSH user is `ubuntu`. Keep the private key on the operator machine. |
| Network | Select the public subnet and dedicated group. Disable automatic public IPv4 assignment and associate the reserved address immediately after launch. |
| Storage | Start with a 128 GiB [encrypted EBS](https://docs.aws.amazon.com/ebs/latest/userguide/ebs-encryption.html) gp3 root volume. Size for live data, build layers and restore space. Review **Delete on termination** and enable termination protection. |
| Advanced details | Require [IMDSv2](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/configuring-instance-metadata-options.html). Leave user data free of secrets. Attach an instance profile only for required AWS access. |

In **EC2 → Elastic IPs**, select the reserved address and choose **Actions →
Associate Elastic IP address**. Select the new instance and its primary
private IPv4 address. Wait for instance status checks and cloud-init.
If package setup ran before association, confirm outbound connectivity and
refresh the package index before staging.

From an authenticated AWS CLI shell, set `AWS_REGION` and `INSTANCE_ID` and
check the destination before opening SSH.

```bash
aws sts get-caller-identity --query Account --output text
aws ec2 describe-instances --region "${AWS_REGION:?}" \
  --instance-ids "${INSTANCE_ID:?}" \
  --query 'Reservations[].Instances[].{State:State.Name,IP:PublicIpAddress,Subnet:SubnetId,IMDS:MetadataOptions.HttpTokens,Groups:SecurityGroups[].GroupId}' \
  --output json
```

Expect the reserved IP, correct subnet and group, state `running` and IMDS
`required`. Point the `SSH_HOST` A record at that IP in the authoritative
[Route 53 public hosted zone](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resource-record-sets-creating.html)
or existing DNS service. Point `HUB_FQDN` there now **only for a new Hub**.
Use a normal A record with the Elastic IP as its value.

Verify the [instance SSH host fingerprint](https://docs.aws.amazon.com/AWSEC2/latest/UserGuide/connection-prereqs-general.html)
in the EC2 system log or another trusted management channel before accepting
the first SSH connection. The EC2 login key pair has a different fingerprint.

## 4. Install or migrate Faultline

If provisioning files from [AWS Secrets Manager](https://docs.aws.amazon.com/secretsmanager/latest/userguide/auth-and-access_iam-policies.html),
scope `secretsmanager:GetSecretValue` to the required secret ARNs. For a
customer-managed KMS key, authorize decryption only as needed. Use the
provisioning role to write the required local files. The deployment does
not resolve secret ARNs itself. Keep AWS access keys out of runtime files.

Continue with [Stage the destination](cloud-migration.md#stage-the-destination)
and follow the appropriate fresh-install or move path through acceptance.
For a move, change the application A record to the Elastic IP only at cutover.
Keep the old host, DNS value and recovery set available for
[rollback](cloud-migration.md#roll-back-a-move).

## 5. Operate the AWS Hub

- Assign the instance and its persistent storage to an
  [AWS Backup plan](https://docs.aws.amazon.com/aws-backup/latest/devguide/creating-a-backup-plan.html).
  Set retention, check job completion and test an isolated restore including
  key access. Keep a coordinated copy of both databases, artifacts, release
  files and secrets alongside infrastructure backups.
- Use CloudWatch alarms for failed instance status checks and disk pressure
  (guest filesystem metrics require a collector). Monitor public HTTPS,
  certificate expiry, backup failures and Device reconnects.
- For timeouts, verify Elastic IP association, the subnet's actual route
  table, every attached security group and both directions of the network
  ACL. If password reset fails, verify authenticated STARTTLS delivery to
  your mail provider, including sender verification and any
  [SES sandbox limits](https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html).
