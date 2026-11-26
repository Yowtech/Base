export const acceptRetryIds = async (ids, participant, willSendMessageAgain, updateSendMessageAgainCount) => {
    const accepted = [];
    for (const id of ids) {
        if (id && (await willSendMessageAgain(id, participant))) {
            accepted.push(id);
            await updateSendMessageAgainCount(id, participant);
        }
    }
    return accepted;
};
