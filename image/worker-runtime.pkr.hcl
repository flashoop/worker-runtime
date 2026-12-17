# The worker-runtime image as a Vultr snapshot, an AWS AMI or a GCP image.
#
# The operator runs this with their own credentials; nothing in this repository or its tests runs
# it. Each build creates one temporary machine, runs build.sh on it, saves the image, and deletes
# the machine. The provider bills the image's storage while it exists.
#
#   packer init image
#
#   # Vultr: the snapshot ID goes in VULTR_SNAPSHOT_ID.
#   export VULTR_API_KEY=...                      # never write a key into a file in this repo
#   packer build -only='vultr.worker' image
#
#   # AWS: your usual AWS credentials (environment or profile). The AMI ID goes in AWS_AMI_ID.
#   packer build -only='amazon-ebs.worker' -var aws_region=us-east-1 image
#
#   # GCP: your own login (gcloud auth application-default login). The image name goes in
#   # GCP_IMAGE.
#   packer build -only='googlecompute.worker' -var gcp_project=<project> image

packer {
  required_plugins {
    vultr = {
      source  = "github.com/vultr/vultr"
      # v3.0.0 is an unreleased git tag without SHA256SUMS/binary assets; v2.7.0 is the latest release.
      version = "~> 2.7"
    }
    amazon = {
      source  = "github.com/hashicorp/amazon"
      version = "~> 1.3"
    }
    googlecompute = {
      source  = "github.com/hashicorp/googlecompute"
      version = "~> 1.1"
    }
  }
}

# Must match WORKER_IMAGE.version in src/image.ts.
variable "image_version" {
  type    = string
  default = "4"
}

variable "vultr_api_key" {
  type      = string
  sensitive = true
  default   = env("VULTR_API_KEY")
}

# One of the Vultr regions workers may use (VULTR_REGIONS in src/provision/vultr.ts).
variable "region" {
  type    = string
  default = "ewr"
}

# One of the AWS regions workers may use (AWS_REGIONS in src/provision/aws.ts). An AMI belongs to
# one region: build it in the region the control plane uses.
variable "aws_region" {
  type    = string
  default = "us-east-1"
}

# Empty: the region's default VPC. Otherwise a subnet with a route to the internet.
variable "aws_subnet_id" {
  type    = string
  default = ""
}

variable "gcp_project" {
  type    = string
  default = ""
}

# A US zone or asia-southeast1 (GCP_ZONE in src/provision/gcp.ts). A GCP image serves every zone.
variable "gcp_zone" {
  type    = string
  default = "us-central1-a"
}

locals {
  name = "worker-runtime-image-v${var.image_version}-${formatdate("YYYYMMDDhhmmss", timestamp())}"
}

source "vultr" "worker" {
  api_key   = var.vultr_api_key
  region_id = var.region
  # The smallest plan workers may use, so the snapshot fits every allowed plan.
  plan_id = "vc2-1c-2gb"
  # Ubuntu 24.04 LTS x64.
  os_id                = 2284
  instance_label       = "worker-runtime-image-build"
  hostname             = "worker-runtime-image-build"
  tags                 = ["worker-runtime", "worker-runtime-image-build"]
  snapshot_description = "worker-runtime-image-v${var.image_version}"
  ssh_username         = "root"
  state_timeout        = "30m"
}

source "amazon-ebs" "worker" {
  region        = var.aws_region
  subnet_id     = var.aws_subnet_id
  instance_type = "t3.small"
  source_ami_filter {
    filters = {
      name                = "ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"
      root-device-type    = "ebs"
      virtualization-type = "hvm"
    }
    # Canonical.
    owners      = ["099720109477"]
    most_recent = true
  }
  associate_public_ip_address = true
  ssh_username                = "ubuntu"
  ami_name                    = local.name
  ami_description             = "worker-runtime image v${var.image_version}"
  # Machines made from the AMI need a session token for the metadata service.
  imds_support = "v2.0"
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }
  # The disk goes with the machine (AWS_ROOT_DEVICE on the control plane is /dev/sda1).
  launch_block_device_mappings {
    device_name           = "/dev/sda1"
    volume_size           = 10
    volume_type           = "gp3"
    delete_on_termination = true
  }
  # Not worker-runtime-env: the control plane's sweep never touches the build machine.
  run_tags = { "worker-runtime" = "image-build" }
  tags     = { "worker-runtime" = "image", "worker-runtime-image-version" = var.image_version }
}

source "googlecompute" "worker" {
  project_id              = var.gcp_project
  zone                    = var.gcp_zone
  source_image_family     = "ubuntu-2404-lts-amd64"
  source_image_project_id = ["ubuntu-os-cloud"]
  machine_type            = "e2-small"
  disk_size               = 10
  ssh_username            = "packer"
  image_name              = local.name
  image_description       = "worker-runtime image v${var.image_version}"
  image_labels            = { "worker-runtime" = "image", "worker-runtime-image-version" = var.image_version }
  # Not worker-runtime-env: the control plane's sweep never touches the build machine.
  labels = { "worker-runtime" = "image-build" }
}

build {
  sources = [
    "source.vultr.worker",
    "source.amazon-ebs.worker",
    "source.googlecompute.worker",
  ]

  provisioner "file" {
    source      = "${path.root}/build.sh"
    destination = "/tmp/worker-runtime-build.sh"
  }

  # As root on Vultr; as the cloud's default user, with sudo, on AWS and GCP.
  provisioner "shell" {
    inline = ["sudo bash /tmp/worker-runtime-build.sh && sudo rm -f /tmp/worker-runtime-build.sh"]
  }
}
