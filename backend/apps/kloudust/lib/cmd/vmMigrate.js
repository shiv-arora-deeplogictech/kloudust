/**
 * vmMigrate.js - Moves a VM to another host. Only cloud admins can run this command.
 * --live moves a running VM without stopping it, --cold shuts it down, moves it and
 * starts it again on the new host if it was running.
 *
 * Params - 0 - vm_name, 1 - hostname for the host to move to, 2 - --live (default) or --cold
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */
const vnet = require(`${KLOUD_CONSTANTS.LIBDIR}/vnet.js`);
const roleman = require(`${KLOUD_CONSTANTS.LIBDIR}/roleenforcer.js`);
const deleteVM = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/deleteVM.js`);
const addVMVnet = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/addVMVnet.js`);
const vmRecovery = require(`${KLOUD_CONSTANTS.LIBDIR}/vmRecovery.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const CMD_CONSTANTS = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/cmdconstants.js`);
const getVMReadiness = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/getVMReadiness.js`);

const MODES = {
    "--live": {script: "liveMigrate.sh", guestAgent: true},
    "--cold": {script: "coldMigrate.sh", guestAgent: false}
};

/**
 * Migrates a VM
 * @param {array} params The incoming params, see above
 */
module.exports.exec = async function(params) {
    if (!roleman.checkAccess(roleman.ACTIONS.edit_cloud_resource)) {params.consoleHandlers.LOGUNAUTH(); return CMD_CONSTANTS.FALSE_RESULT();}
    const [vm_name_raw, hostToName, modeName="--live"] = params, mode = MODES[modeName];
    if (!mode) return _logError(`Bad migration mode ${modeName}, use --live or --cold`, params);

    const {result, error, vm, sourceHost, hosts} = await vmRecovery.getCompatibleHosts(vm_name_raw);
    if (!result) return _logError(error || "Unable to locate compatible hosts for migration", params);
    const hostTo = hosts.find(host => host.hostname.toLowerCase() == String(hostToName).toLowerCase());
    if (!hostTo) return _logError(`Host ${hostToName} is not a compatible destination for VM ${vm_name_raw}`, params);

    if (mode.guestAgent && !(await getVMReadiness.checkReadiness(vm.name, sourceHost, params.consoleHandlers)).status)
        return _logError(`VM ${vm.name_raw} is not ready for guest-agent-dependent operations`, params);

    for (const vm_vnet of await addVMVnet.getVMVnets(vm.name_raw))
        await vnet.expandVnetToHost((await dbAbstractor.getVnetName(vm_vnet)).name, hostTo, params.consoleHandlers, true);

    const results = await vmRecovery.runScript(sourceHost, mode.script, params.consoleHandlers,
        vm.name, hostTo.hostaddress, hostTo.rootid, hostTo.rootpw, hostTo.hostkey, hostTo.port);
    if (!results.result) return results;
    if (mode.guestAgent) await vmRecovery.runScript(hostTo, "guestNetworkReapply.sh", params.consoleHandlers, vm.name, "netplan apply");

    // on shared storage both hosts see the same disks, so deleteVM on either host would recycle the only copy
    const deleteFromHost = !(results.stdout||"").includes("KD_SHARED_STORAGE=true");
    if (!await dbAbstractor.updateVMHost(vm.id, hostTo.hostname)) {
        params.consoleHandlers.LOGERROR(`DB failed but VM ${vm.name_raw} was migrated to ${hostTo.hostname}, aborting.`);
        if (!deleteFromHost) params.consoleHandlers.LOGERROR(`VM ${vm.name_raw} is left on ${hostTo.hostname}, fix its host in the DB.`);
        else if (!(await deleteVM.deleteVMFromHost(vm.name, hostTo, params.consoleHandlers)).result)
            params.consoleHandlers.LOGERROR(`Unable to delete the VM ${vm.name_raw} from the new host, cleanup failed.`);
        return {...results, result: false};
    }
    if (deleteFromHost && !(await deleteVM.deleteVMFromHost(vm.name, sourceHost, params.consoleHandlers)).result)
        params.consoleHandlers.LOGWARN(`VM ${vm.name_raw} was migrated but could not be deleted from ${sourceHost.hostname}, clean it up by hand.`);
    return results;
}

function _logError(error, params) {params.consoleHandlers.LOGERROR(error); return CMD_CONSTANTS.FALSE_RESULT(error);}
