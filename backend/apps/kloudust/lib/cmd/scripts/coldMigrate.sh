#!/bin/bash

# Moves a VM to another host, shutting it down first and starting it there again if it was running.
# Params
# {1} - Domain / VM name
# {2} - The IP for the host to migrate to
# {3} - The host to migrate to admin ID
# {4} - The host to migrate to admin password
# {5} - The host to migrate to host key
# {6} - The host to migrate to SSH port

DOMAIN="{1}"
HOSTTO="{2}"
HOSTTOID="{3}"
HOSTTOPW='{4}'
HOSTTOHOSTKEY='{5}'
HOSTTOPORT='{6}'
SHUTDOWN_WAIT=120
set -o pipefail

remoteSSH() {
    sshpass -p "$HOSTTOPW" ssh -o StrictHostKeyChecking=accept-new -p "$HOSTTOPORT" "$HOSTTOID@$HOSTTO" "$@"
}

function exitFailed() {
    if [ -n "$CLEANUP_REMOTE" ]; then remoteSSH "virsh undefine $DOMAIN; rm -rf $FILES" > /dev/null 2>&1; fi
    if [ -n "$RESTART_LOCAL" ]; then virsh start $DOMAIN; fi
    echo Error: $1
    echo Failed
    exit 1
}

# Hosts with the same storage ID mount the same shared storage, so the disks must not be copied (it'd copy onto itself)
STORAGE_ID_FILE=/kloudust/shared/.kloudust_storage_id
LOCAL_STORAGE_ID=`cat $STORAGE_ID_FILE 2>/dev/null`
REMOTE_STORAGE_ID=`remoteSSH "cat $STORAGE_ID_FILE 2>/dev/null"`
SHARED_STORAGE=false
if [ -n "$LOCAL_STORAGE_ID" ] && [ "$LOCAL_STORAGE_ID" == "$REMOTE_STORAGE_ID" ]; then
    SHARED_STORAGE=true
    echo KD_SHARED_STORAGE=true     # vmMigrate.js reads this
    echo Both hosts use the same shared storage, disks will not be copied
fi

VM_FILES=`virsh domblklist $DOMAIN --details | awk '$1=="file" && $4!="-" {print $4}' | grep -vE "^/kloudust/(drivers|catalog)/"`  # drivers and catalog are on every host
NVRAM=`virsh dumpxml $DOMAIN | grep -oP '<nvram[^>]*>\K[^<]+'`
FILES=`ls -d $VM_FILES $NVRAM /kloudust/snapshots/$DOMAIN.* /kloudust/metadata/$DOMAIN.* /kloudust/system/firewall/fw_${DOMAIN}_*.sh 2> /dev/null`
if [ "$SHARED_STORAGE" == "true" ]; then FILES=`for FILE in $FILES; do [[ "$(readlink -f $FILE)" == /kloudust/shared/* ]] || echo $FILE; done`; fi
FILES=`echo $FILES | xargs`
echo Files to copy: $FILES

CONFLICTS=`remoteSSH "virsh dominfo $DOMAIN > /dev/null 2>&1 && echo $DOMAIN; ${FILES:+ls -d $FILES 2> /dev/null;} echo checked"`
if [ "$CONFLICTS" != "checked" ]; then exitFailed "$HOSTTO is unreachable or already has $CONFLICTS"; fi

if [ "`virsh domstate $DOMAIN | xargs`" != "shut off" ]; then
    echo Shutting down $DOMAIN
    RESTART_LOCAL=1
    virsh shutdown $DOMAIN
    for i in `seq $SHUTDOWN_WAIT`; do [ "`virsh domstate $DOMAIN | xargs`" == "shut off" ] && break; sleep 1; done
    if [ "`virsh domstate $DOMAIN | xargs`" != "shut off" ] && ! virsh destroy $DOMAIN; then exitFailed "Unable to shut down $DOMAIN"; fi
fi
WAS_RUNNING=$RESTART_LOCAL

CLEANUP_REMOTE=1
if [ -n "$FILES" ]; then
    echo Copying $DOMAIN files to $HOSTTO
    if ! tar -cSPf - $FILES | remoteSSH "tar -xpPf -"; then exitFailed "Copying files to $HOSTTO failed"; fi
fi

echo Defining $DOMAIN on $HOSTTO
if ! virsh dumpxml --inactive --security-info $DOMAIN | remoteSSH "cat > /kloudust/metadata/$DOMAIN.xml && virsh define /kloudust/metadata/$DOMAIN.xml && virsh autostart $DOMAIN"; then
    exitFailed "Unable to define $DOMAIN on $HOSTTO"
fi

if [ -n "$WAS_RUNNING" ]; then
    echo Starting $DOMAIN on $HOSTTO
    if ! remoteSSH "virsh start $DOMAIN"; then exitFailed "Unable to start $DOMAIN on $HOSTTO"; fi
fi
CLEANUP_REMOTE=""; RESTART_LOCAL=""     # it runs on the new host now, rolling back would start it twice

# On shared storage vmMigrate.js does not run deleteVM on this host (it would recycle the shared disks), clean up here
if [ "$SHARED_STORAGE" == "true" ]; then
    if ! virsh undefine $DOMAIN --nvram; then echo Warning: Unable to undefine $DOMAIN on this host, undefine it by hand; fi
    rm -f /kloudust/system/firewall/fw_${DOMAIN}_*.sh
fi

printf "\n\nVM $DOMAIN migrated successfully to $HOSTTO\n"
exit 0
