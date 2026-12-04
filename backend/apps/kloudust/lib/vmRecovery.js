/**
 * Kloudust's VM recovery library - contains the helpers for VM recovery.
 *
 * (C) 2026 TekMonks. All rights reserved.
 * License: See enclosed LICENSE file.
 */
const createVM = require(`${KLOUD_CONSTANTS.LIBDIR}/cmd/createVM.js`);
const dbAbstractor = require(`${KLOUD_CONSTANTS.LIBDIR}/dbAbstractor.js`);
const {xforge} = require(`${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/xforge`);

/**
 * Runs the given script from lib/cmd/scripts on the host.
 * @param {object} host The host to run it on
 * @param {string} script The script file name
 * @param {object} consoleHandlers The console handlers
 * @param {...string} scriptParams The script params
 * @returns The xforge results
 */
exports.runScript = (host, script, consoleHandlers, ...scriptParams) => xforge({
    colors: KLOUD_CONSTANTS.COLORED_OUT,
    file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
    console: consoleHandlers,
    other: [host.hostaddress, host.rootid, host.rootpw, host.hostkey, host.port, `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/${script}`, ...scriptParams]
});

/**
 * Finds the hosts the VM can be moved to, the generic available-host chooser first, then the same CPU vendor.
 * @param {string} vm_name_raw The VM name
 * @returns {result, error, vm, sourceHost, sourceVendor, hosts}
 */
exports.getCompatibleHosts = async function(vm_name_raw) {
    const vm_name = createVM.resolveVMName(vm_name_raw);
    const vm = await dbAbstractor.getVM(vm_name);
    if (!vm) return {result: false, error: "Bad VM name or VM not found"};

    const sourceHost = await dbAbstractor.getHostEntry(vm.hostname);
    if (!sourceHost) return {result: false, error: "Bad hostname for the VM or host not found"};

    const sourceVendor = _getProcessorVendor(sourceHost.processor);
    if (!sourceVendor) return {result: false, error: `Unknown CPU vendor for source host ${sourceHost.hostname}`};

    const availableHosts = await dbAbstractor.getAvailableHosts(vm.cpus, vm.memory, vm.disk, vm.arch, {
        cpu_factor: KLOUD_CONSTANTS.CONF.VCPU_TO_PHYSICAL_CPU_FACTOR,
        mem_factor: KLOUD_CONSTANTS.CONF.VMEM_TO_PHYSICAL_MEM_FACTOR
    });
    if (!availableHosts) return {result: false, error: "Unable to fetch available hosts"};

    const compatibleHosts = [];
    for (const availableHost of availableHosts) {
        if (availableHost.hostname == sourceHost.hostname) continue;

        const hostInfo = await dbAbstractor.getHostEntry(availableHost.hostname);
        if (!hostInfo) continue;

        const targetVendor = _getProcessorVendor(hostInfo.processor);
        if (targetVendor != sourceVendor) continue;

        compatibleHosts.push({
            ...hostInfo,
            free_cpu: availableHost.free_cpu,
            free_ram: availableHost.free_ram,
            free_disk: availableHost.free_disk
        });
    }

    return {result: true, vm, sourceHost, sourceVendor, hosts: compatibleHosts};
}

/**
 * Saves the VM's current config (XML, cores, memory, disks) to /kloudust/metadata on its host.
 * @param {object} vm The VM from the DB, with its disks already updated
 * @param {object} hostInfo The host the VM is on
 * @param {object} consoleHandlers The console handlers
 * @returns {boolean} true on success, false otherwise
 */
exports.saveVMMetadata = async function(vm, hostInfo, consoleHandlers) {
    const detachedDisks = (vm.disks||[]).filter(disk => disk.attached === false).map(disk => disk.diskname);
    const results = await xforge({
        colors: KLOUD_CONSTANTS.COLORED_OUT,
        file: `${KLOUD_CONSTANTS.THIRD_PARTY_DIR}/xforge/samples/remoteCmd.xf.js`,
        console: consoleHandlers,
        other: [
            hostInfo.hostaddress, hostInfo.rootid, hostInfo.rootpw, hostInfo.hostkey, hostInfo.port,
            `${KLOUD_CONSTANTS.LIBDIR}/cmd/scripts/saveVMMetadata.sh`, vm.name, detachedDisks.join(" ")
        ]
    });
    if (!results.result) consoleHandlers.LOGWARN(`Unable to save the metadata for VM ${vm.name}.`);
    return results.result;
}

function _getProcessorVendor(processor="") {
    const processor_lc = processor.toLowerCase();

    if (processor_lc.includes("intel") || processor_lc.includes("genuineintel")) return "intel";
    if (processor_lc.includes("amd") || processor_lc.includes("authenticamd")) return "amd";

    return "";
}
