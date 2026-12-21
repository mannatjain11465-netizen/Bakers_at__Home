import mongoose from "mongoose";
import Order from "../models/Orders.js";

export const acquireOrderCoordinationWrite = async (orderId, session) => {
    if (
        !(session instanceof mongoose.mongo.ClientSession) ||
        !session.inTransaction()
    ) {
        throw new TypeError(
            "An active MongoDB transaction session is required."
        );
    }

    return Order.findOneAndUpdate(
        { _id: orderId },
        { $inc: { __v: 1 } },
        { new: true, session, timestamps: false }
    )
        .select("_id __v")
        .lean();
};
